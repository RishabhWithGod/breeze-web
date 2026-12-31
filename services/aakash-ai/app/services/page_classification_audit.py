"""Per-page classification diagnostic — why is a sheet not a drawing page?

The question this answers
-------------------------
A 21-page electrical set classified **ELECTRICAL** at document level with 628
evidence, yet produced **0 drawing pages**, so 32 templates searched nothing. The
page-type classifier is title-band driven, and on that set the title band is often
not a title:

* pages whose largest text band is a row of DEVICE TAGS (``S S F F F T T F F T
  S S S J J J J``) classify as ``GENERAL_NOTES`` — those rows are the strongest
  possible evidence that the sheet IS a device plan;
* pages with ~183,000 vector drawing items classify as ``OTHER`` because their
  largest band is a street address.

This module does not change that decision. It records, per page, what the
classifier concluded and what the page's own runtime evidence says, so the
disagreement is visible and measurable instead of being inferred from a zero.

Purely observational: it reads a page and writes JSON. Nothing here feeds detection.
"""
from __future__ import annotations

import logging
import re
from dataclasses import dataclass, field
from typing import Any

logger = logging.getLogger(__name__)

# Page types this diagnostic reports, per requirement D.
LEGEND = "LEGEND"
DRAWING = "DRAWING"
SCHEDULE = "SCHEDULE"
NOTES = "NOTES"
COVER = "COVER"
DETAIL = "DETAIL"
UNKNOWN = "UNKNOWN"

# How the production classifier's own vocabulary maps onto the reported set.
_PRODUCTION_TO_REPORTED = {
    "PLAN": DRAWING, "LIGHTING_PLAN": DRAWING, "POWER_PLAN": DRAWING,
    "FLOOR_PLAN": DRAWING, "ENLARGED_PLAN": DRAWING,
    "RISER": DRAWING, "SINGLE_LINE": DRAWING,
    "LEGEND": LEGEND, "SCHEDULE": SCHEDULE,
    "GENERAL_NOTES": NOTES, "SPECIFICATION": NOTES, "FORMS": NOTES,
    "ENERGY_COMPLIANCE": NOTES, "COVER": COVER, "INDEX": COVER,
    "OTHER": UNKNOWN, "": UNKNOWN,
}

# A device tag is a short upper-case token, optionally parenthesised or numbered:
# S, S3, F, J, T, (E), Pa, R3. A ROW of them is a plan's device labelling, and is
# the signal the title-band classifier mistakes for prose.
_TAG_RE = re.compile(r"^\(?[A-Z]{1,3}[0-9]{0,2}\)?[a-z]?$")

# Thresholds are RELATIVE to the document being assessed (percentiles), not absolute
# counts, so a dense consultant set and a sparse one are both handled without any
# fixed number tied to a particular drawing.
_DENSE_PERCENTILE = 0.60
_TAG_ROW_MIN = 6


def _tag_ratio(text: str) -> float:
    toks = [t for t in str(text or "").split() if t]
    if not toks:
        return 0.0
    return sum(1 for t in toks if _TAG_RE.match(t)) / len(toks)


@dataclass
class PageVerdict:
    page: int
    classification: str = UNKNOWN
    production_page_type: str = ""
    is_template_candidate: bool = False
    score: float = 0.0
    evidence: list[str] = field(default_factory=list)
    negative_evidence: list[str] = field(default_factory=list)
    disagreement: str = ""

    def to_dict(self) -> dict[str, Any]:
        return {
            "page": self.page,
            "classification": self.classification,
            "score": round(self.score, 2),
            "evidence": self.evidence,
            "negative_evidence": self.negative_evidence,
            "production_page_type": self.production_page_type,
            "is_template_candidate": self.is_template_candidate,
            "disagreement": self.disagreement,
        }


def audit(document, legend=None, scope=None) -> dict:
    """Assess every page and report the classifier's verdict beside the evidence."""
    pages = list(getattr(document, "unique_pages", None) or [])
    if not pages:
        return {"pages": [], "summary": {}}

    draw_counts = sorted(len(getattr(p, "drawings", None) or []) for p in pages)
    idx = int(_DENSE_PERCENTILE * (len(draw_counts) - 1))
    dense_cut = draw_counts[idx] if draw_counts else 0

    legend_index = getattr(legend, "page_index", None)
    verdicts: list[PageVerdict] = []
    for page in pages:
        ptype = getattr(page, "page_type", "") or ""
        v = PageVerdict(
            page=getattr(page, "number", 0),
            production_page_type=ptype,
            is_template_candidate=bool(getattr(page, "is_template_candidate", False)),
            classification=_PRODUCTION_TO_REPORTED.get(ptype, UNKNOWN),
        )
        n_draw = len(getattr(page, "drawings", None) or [])
        n_words = len(getattr(page, "words", None) or [])
        title = getattr(page, "title_text", "") or ""
        tag_ratio = _tag_ratio(title)

        if getattr(page, "index", None) == legend_index:
            v.classification = LEGEND
            v.evidence.append("identified as this document's legend page")

        # --- independent drawing evidence --------------------------------- #
        if n_draw >= max(1, dense_cut):
            v.score += 2.0
            v.evidence.append(
                f"vector density {n_draw} items (>= p{int(_DENSE_PERCENTILE * 100)} "
                f"of this document at {dense_cut})")
        if tag_ratio >= 0.5 and len(title.split()) >= _TAG_ROW_MIN:
            v.score += 3.0
            v.evidence.append(
                f"title band is a row of DEVICE TAGS ({tag_ratio:.0%} of "
                f"{len(title.split())} tokens) — plan labelling, not prose")
        if scope is not None and getattr(scope, "page_allows_electrical", None):
            try:
                if scope.page_allows_electrical(v.page):
                    v.score += 1.0
                    v.evidence.append("page scope establishes electrical evidence")
            except Exception:
                pass
        if n_words and n_draw / max(1, n_words) > 5.0:
            v.score += 1.0
            v.evidence.append(
                f"geometry dominates text ({n_draw} items vs {n_words} words)")

        # --- negative evidence ------------------------------------------- #
        if n_draw < dense_cut * 0.25:
            v.negative_evidence.append(f"sparse geometry ({n_draw} items)")
        if n_words > 800 and tag_ratio < 0.3:
            v.negative_evidence.append(
                f"text heavy ({n_words} words) with a prose title band")
        if v.classification in (SCHEDULE, NOTES, COVER):
            v.negative_evidence.append(
                f"production classifier typed this {ptype}")

        # --- the disagreement, which is the point of this artefact -------- #
        if (not v.is_template_candidate and v.score >= 3.0
                and v.classification not in (LEGEND, COVER)):
            v.disagreement = (
                f"page carries drawing evidence (score {v.score:.1f}) but is typed "
                f"{ptype!r}, so template matching SKIPS it")
        verdicts.append(v)

    candidates = sum(1 for v in verdicts if v.is_template_candidate)
    disagreements = [v for v in verdicts if v.disagreement]
    summary = {
        "pages": len(verdicts),
        "template_candidates": candidates,
        "reported_drawing_pages": sum(1 for v in verdicts
                                      if v.classification == DRAWING),
        "pages_with_drawing_evidence_but_skipped": len(disagreements),
        "dense_geometry_cut": dense_cut,
        "note": "",
    }
    if candidates == 0 and disagreements:
        summary["note"] = (
            f"NO page is a template candidate, yet {len(disagreements)} page(s) carry "
            "positive drawing evidence. Detection therefore searches nothing. The "
            "page-type classifier is title-band driven and these sheets' largest text "
            "band is device tags or an address rather than a sheet title.")
    logger.info("page classification audit | %d page(s), %d template candidate(s), "
                "%d with drawing evidence but skipped%s",
                len(verdicts), candidates, len(disagreements),
                f" — {summary['note']}" if summary["note"] else "")
    return {"summary": summary, "pages": [v.to_dict() for v in verdicts]}
