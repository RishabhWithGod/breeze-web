"""Universal Document Analyzer — standalone document-understanding pass.

Purpose
=======
Different electrical consultants (North Face, Sufi Chai House, and future
unknown offices) lay their drawing sets out differently. There is no guarantee
that a legend exists, that it is upright, that only one legend exists, that
schedules sit on the same page as their plans, or that the sheet title lives in
the same corner of the title block. The rest of the pipeline (legend detector →
template → vector → vision → BOQ) makes local, per-stage decisions and has no
single place that *understands the document as a whole*.

This module fills that gap. It inspects **every** page once and emits a
structured, JSON-serialisable description of what each page is and where its
interesting regions are:

    * page number / index
    * page rotation (0 / 90 / 180 / 270, as the raster is drawn)
    * sheet number (e.g. ``E5.1``)
    * sheet title (the descriptive text band)
    * page type (Lighting Plan, Panel Schedule, One Line Diagram, …)
    * drawing confidence (how strongly the page reads as a scaled plan)
    * candidate symbol regions (where glyph/legend graphics likely live)
    * candidate schedule regions (where tabular schedules likely live)

Design constraints (this phase)
===============================
* **Standalone.** Nothing here imports from — or is imported by — the pipeline,
  legend detector, template matcher, vector matcher, vision client, fusion,
  BOQ, routes or schemas. It reuses :mod:`app.services.pdf_ingestion` **only**
  to obtain rendered pages, and it treats every ``Page`` as read-only. It never
  mutates a page, never changes a threshold, and produces no side effects on the
  existing flow.
* **No AI / no network.** Deterministic keyword + geometry + density heuristics
  only, exactly like the existing :mod:`app.services.page_classifier`. OpenCV is
  imported lazily and every code path degrades gracefully when it is absent.
* **Additive taxonomy.** The page-type labels here are the human-facing names
  the caller asked for (``"Lighting Plan"``, ``"Panel Schedule"`` …). They are
  intentionally independent of :class:`page_classifier.PageType` so wiring this
  analyzer in later cannot perturb the enum the current filters rely on.

Nothing downstream consumes this module yet — it is a self-contained analysis
surface that a later integration phase can opt into. See the module-level
``analyze_pdf`` / :func:`analyze_document` entry points.
"""
from __future__ import annotations

import json
import logging
import re
from dataclasses import asdict, dataclass, field
from enum import Enum
from functools import lru_cache
from typing import Any

import numpy as np

from app.services.pdf_ingestion import Document, Page, ingest_pdf

try:  # OpenCV is optional; rotation refinement degrades to word-box geometry.
    import cv2
except Exception:  # pragma: no cover - import guard (headless boxes)
    cv2 = None

logger = logging.getLogger(__name__)


# --------------------------------------------------------------------------- #
# Whole-word matching (RC1 fix).                                              #
# --------------------------------------------------------------------------- #
# Substring matching (``if "PLAN" in text``) is what let "PLANning",
# "Floor PLANning" and "PLANning Notes" masquerade as an Electrical Plan. Every
# keyword/phrase test in this module now runs on *whole-word token sequences*:
# a phrase matches only when its tokens appear as a contiguous run of complete
# tokens, so "PLAN" can never match inside "PLANNING".
_WORD_RE = re.compile(r"[A-Za-z0-9]+")


def _word_tokens(s: str) -> tuple[str, ...]:
    """Upper-cased whole-word token tuple ('PLAN, ELEV.' -> ('PLAN', 'ELEV'))."""
    return tuple(_WORD_RE.findall((s or "").upper()))


@lru_cache(maxsize=1024)
def _pt(phrase: str) -> tuple[str, ...]:
    """Token tuple of a rule phrase (cached — rule tables are fixed)."""
    return _word_tokens(phrase)


def _tok_eq(a: str, b: str) -> bool:
    """Whole-token equality, tolerant of a single trailing-``S`` plural.

    ``PLAN``≡``PLANS`` and ``SPECIFICATION``≡``SPECIFICATIONS`` (so a plural in
    the sheet text still matches a singular rule), while ``PLAN``≠``PLANNING``
    (RC1 stays intact — only an exact ±S differs)."""
    if a == b:
        return True
    if len(a) > len(b):
        a, b = b, a
    return len(b) - len(a) == 1 and b[-1] == "S" and b[:-1] == a


def _seq_at(tokens: tuple[str, ...], i: int, ptoks: tuple[str, ...]) -> bool:
    return all(_tok_eq(tokens[i + j], ptoks[j]) for j in range(len(ptoks)))


def _phrase_present(tokens: tuple[str, ...], ptoks: tuple[str, ...]) -> bool:
    """True when ``ptoks`` occurs as a contiguous whole-token run in ``tokens``
    (plural-tolerant per :func:`_tok_eq`)."""
    n, m = len(ptoks), len(tokens)
    if n == 0 or n > m:
        return False
    for i in range(m - n + 1):
        if _seq_at(tokens, i, ptoks):
            return True
    return False


def _phrase_count(tokens: tuple[str, ...], ptoks: tuple[str, ...]) -> int:
    """Number of non-overlapping whole-token occurrences of ``ptoks``."""
    n, m = len(ptoks), len(tokens)
    if n == 0 or n > m:
        return 0
    c, i = 0, 0
    while i <= m - n:
        if _seq_at(tokens, i, ptoks):
            c += 1
            i += n
        else:
            i += 1
    return c


# --------------------------------------------------------------------------- #
# Page-type taxonomy (human-facing names requested for this phase).           #
# --------------------------------------------------------------------------- #
class DocPageType(str, Enum):
    LIGHTING_PLAN = "Lighting Plan"
    POWER_PLAN = "Power Plan"
    ELECTRICAL_PLAN = "Electrical Plan"
    LEGEND = "Legend"
    LIGHTING_LEGEND = "Lighting Legend"
    FIXTURE_SCHEDULE = "Fixture Schedule"
    PANEL_SCHEDULE = "Panel Schedule"
    ONE_LINE_DIAGRAM = "One Line Diagram"
    SPECIFICATION = "Specification"
    GENERAL_NOTES = "General Notes"
    COVER = "Cover"
    # Fallbacks — kept out of the requested list but needed so every page maps
    # to *something* rather than silently guessing a wrong plan type.
    OTHER = "Other"


# Plan-family types carry installed devices; used for drawing-confidence priors.
_PLAN_TYPES = frozenset(
    {DocPageType.LIGHTING_PLAN, DocPageType.POWER_PLAN, DocPageType.ELECTRICAL_PLAN}
)


# --------------------------------------------------------------------------- #
# Discipline taxonomy (RC2 fix — Stage 1 of two-stage classification).        #
# --------------------------------------------------------------------------- #
class Discipline(str, Enum):
    ELECTRICAL = "Electrical"
    LIGHTING = "Lighting"
    POWER = "Power"
    FIRE_ALARM = "Fire Alarm"
    LOW_VOLTAGE = "Low Voltage"
    ARCHITECTURAL = "Architectural"
    MECHANICAL = "Mechanical"
    STRUCTURAL = "Structural"
    CIVIL = "Civil"
    LANDSCAPE = "Landscape"
    GENERAL = "General"
    UNKNOWN = "Unknown"


# Electrical family: disciplines whose sheets carry electrical takeoff content.
# Only these pass Stage 1 into the full electrical page-type classifier; any
# other discipline is gated to OTHER so architectural / mechanical / structural /
# civil / landscape sheets are no longer forced into the electrical taxonomy.
_ELECTRICAL_FAMILY = frozenset(
    {
        Discipline.ELECTRICAL,
        Discipline.LIGHTING,
        Discipline.POWER,
        Discipline.FIRE_ALARM,
        Discipline.LOW_VOLTAGE,
    }
)

# Discipline keyword vocabulary: (phrase, discipline, weight). Matched whole-word
# (RC1). Weights reflect how strongly a phrase pins a discipline; specific
# multi-word phrases outweigh bare tokens. The best-scoring discipline wins.
_DISCIPLINE_KEYWORDS: tuple[tuple[str, Discipline, float], ...] = (
    # Electrical (core)
    ("electrical", Discipline.ELECTRICAL, 2.5),
    ("panel schedule", Discipline.ELECTRICAL, 2.0),
    ("panelboard", Discipline.ELECTRICAL, 1.5),
    ("panel", Discipline.ELECTRICAL, 0.8),
    ("circuit", Discipline.ELECTRICAL, 1.0),
    ("conduit", Discipline.ELECTRICAL, 1.0),
    ("feeder", Discipline.ELECTRICAL, 1.0),
    ("receptacle", Discipline.ELECTRICAL, 1.5),
    ("one line", Discipline.ELECTRICAL, 2.0),
    ("single line", Discipline.ELECTRICAL, 2.0),
    ("riser", Discipline.ELECTRICAL, 1.2),
    ("switchgear", Discipline.ELECTRICAL, 1.5),
    ("switchboard", Discipline.ELECTRICAL, 1.5),
    # Lighting (electrical sub-discipline)
    ("lighting plan", Discipline.LIGHTING, 2.5),
    ("lighting fixture", Discipline.LIGHTING, 2.0),
    ("luminaire", Discipline.LIGHTING, 2.0),
    ("lighting", Discipline.LIGHTING, 1.0),
    # Power (electrical sub-discipline)
    ("power plan", Discipline.POWER, 2.5),
    # Fire alarm
    ("fire alarm", Discipline.FIRE_ALARM, 2.5),
    ("facp", Discipline.FIRE_ALARM, 2.0),
    ("notification appliance", Discipline.FIRE_ALARM, 2.0),
    # Low voltage / technology
    ("low voltage", Discipline.LOW_VOLTAGE, 2.0),
    ("telecommunications", Discipline.LOW_VOLTAGE, 2.0),
    ("structured cabling", Discipline.LOW_VOLTAGE, 2.0),
    ("data outlet", Discipline.LOW_VOLTAGE, 1.5),
    ("security", Discipline.LOW_VOLTAGE, 1.0),
    # Architectural
    ("architectural", Discipline.ARCHITECTURAL, 2.5),
    ("reflected ceiling", Discipline.ARCHITECTURAL, 2.0),
    ("door schedule", Discipline.ARCHITECTURAL, 2.0),
    ("finish schedule", Discipline.ARCHITECTURAL, 2.0),
    ("wall type", Discipline.ARCHITECTURAL, 1.5),
    ("partition", Discipline.ARCHITECTURAL, 1.5),
    ("building section", Discipline.ARCHITECTURAL, 1.5),
    ("code plan", Discipline.ARCHITECTURAL, 1.5),
    ("egress", Discipline.ARCHITECTURAL, 1.5),
    ("accessibility", Discipline.ARCHITECTURAL, 1.5),
    ("accessible route", Discipline.ARCHITECTURAL, 1.5),
    ("floor plan", Discipline.ARCHITECTURAL, 1.2),
    ("elevation", Discipline.ARCHITECTURAL, 0.8),
    # Mechanical / plumbing
    ("mechanical", Discipline.MECHANICAL, 2.5),
    ("hvac", Discipline.MECHANICAL, 2.0),
    ("ductwork", Discipline.MECHANICAL, 2.0),
    ("plumbing", Discipline.MECHANICAL, 2.0),
    ("piping", Discipline.MECHANICAL, 1.5),
    ("equipment plan", Discipline.MECHANICAL, 1.5),
    # Structural
    ("structural", Discipline.STRUCTURAL, 2.5),
    ("foundation", Discipline.STRUCTURAL, 2.0),
    ("framing", Discipline.STRUCTURAL, 2.0),
    ("column schedule", Discipline.STRUCTURAL, 2.0),
    ("footing", Discipline.STRUCTURAL, 1.5),
    ("rebar", Discipline.STRUCTURAL, 1.5),
    # Civil
    ("civil", Discipline.CIVIL, 2.5),
    ("grading", Discipline.CIVIL, 2.0),
    ("site plan", Discipline.CIVIL, 1.5),
    ("utility plan", Discipline.CIVIL, 1.5),
    ("paving", Discipline.CIVIL, 1.5),
    ("sanitary", Discipline.CIVIL, 1.0),
    ("storm", Discipline.CIVIL, 1.0),
    # Landscape
    ("landscape", Discipline.LANDSCAPE, 2.5),
    ("planting", Discipline.LANDSCAPE, 2.0),
    ("irrigation", Discipline.LANDSCAPE, 2.0),
    # General (discipline-neutral document sheets)
    ("cover sheet", Discipline.GENERAL, 2.0),
    ("title sheet", Discipline.GENERAL, 2.0),
    ("sheet index", Discipline.GENERAL, 2.0),
    ("drawing index", Discipline.GENERAL, 2.0),
    ("general notes", Discipline.GENERAL, 1.5),
    ("code data", Discipline.GENERAL, 1.0),
    ("abbreviations", Discipline.GENERAL, 0.8),
)

# Sheet-number discipline prefixes. Two-letter prefixes are tested before
# single-letter so "EL" (lighting) beats "E" (electrical). A modest weight so an
# explicit discipline keyword in the title always outranks a bare prefix.
_SHEET_PREFIX_DISCIPLINE: tuple[tuple[str, Discipline], ...] = (
    ("ED", Discipline.ELECTRICAL),
    ("EE", Discipline.ELECTRICAL),
    ("EP", Discipline.POWER),
    ("EL", Discipline.LIGHTING),
    ("ES", Discipline.ELECTRICAL),
    ("FA", Discipline.FIRE_ALARM),
    ("TC", Discipline.LOW_VOLTAGE),
    ("AD", Discipline.ARCHITECTURAL),
    ("SD", Discipline.STRUCTURAL),
    ("CD", Discipline.CIVIL),
    ("GN", Discipline.GENERAL),
    ("E", Discipline.ELECTRICAL),
    ("A", Discipline.ARCHITECTURAL),
    ("M", Discipline.MECHANICAL),
    ("H", Discipline.MECHANICAL),
    ("P", Discipline.MECHANICAL),
    ("S", Discipline.STRUCTURAL),
    ("C", Discipline.CIVIL),
    ("L", Discipline.LANDSCAPE),
    ("T", Discipline.LOW_VOLTAGE),
    ("G", Discipline.GENERAL),
)
# A prefix read from the title block is the drafter's authoritative discipline
# letter, so it is weighted well above a prefix taken from the (body-
# contaminated) detected sheet number — high enough to beat incidental
# cross-discipline words in the body, but below an explicit discipline keyword in
# the title (so a sheet titled "MECHANICAL …" on an E-number still reads
# Mechanical).
_TITLE_PREFIX_WEIGHT = 3.0
_SHEET_PREFIX_WEIGHT = 1.5

_SHEET_PREFIX_RE = re.compile(r"^([A-Z]{1,3})")

# Title-band rules, most specific first. Matched against the sheet's largest
# descriptive text band so the small-font drawing-index listing cannot win.
# Mirrors the ordering discipline of page_classifier._TITLE_RULES but emits the
# human-facing taxonomy above (and adds the legend/schedule granularity the
# caller asked for).
_TITLE_RULES: tuple[tuple[str, DocPageType], ...] = (
    ("TITLE SHEET", DocPageType.COVER),
    ("COVER SHEET", DocPageType.COVER),
    ("LIGHTING FIXTURE SCHEDULE", DocPageType.FIXTURE_SCHEDULE),
    ("LUMINAIRE SCHEDULE", DocPageType.FIXTURE_SCHEDULE),
    ("FIXTURE SCHEDULE", DocPageType.FIXTURE_SCHEDULE),
    ("PANEL SCHEDULE", DocPageType.PANEL_SCHEDULE),
    ("PANELBOARD SCHEDULE", DocPageType.PANEL_SCHEDULE),
    ("LIGHTING LEGEND", DocPageType.LIGHTING_LEGEND),
    ("LIGHTING PLAN", DocPageType.LIGHTING_PLAN),
    ("POWER PLAN", DocPageType.POWER_PLAN),
    ("LIGHTING SYMBOL", DocPageType.LIGHTING_LEGEND),
    ("ELECTRICAL LEGEND", DocPageType.LEGEND),
    ("SYMBOL LEGEND", DocPageType.LEGEND),
    ("ELECTRICAL SYMBOLS", DocPageType.LEGEND),
    ("SCHEDULE OF SYMBOLS", DocPageType.LEGEND),
    ("SINGLE LINE", DocPageType.ONE_LINE_DIAGRAM),
    ("ONE LINE", DocPageType.ONE_LINE_DIAGRAM),
    ("ONE-LINE", DocPageType.ONE_LINE_DIAGRAM),
    ("RISER DIAGRAM", DocPageType.ONE_LINE_DIAGRAM),
    ("SPECIFICATION", DocPageType.SPECIFICATION),
    ("GENERAL NOTES", DocPageType.GENERAL_NOTES),
    ("ELECTRICAL PLAN", DocPageType.ELECTRICAL_PLAN),
    ("LEGEND", DocPageType.LEGEND),
    ("PLAN", DocPageType.ELECTRICAL_PLAN),  # generic plan, last
)

# Full-text fallback — NON-plan labels only. The full page text carries the
# drawing-index listing (which names every plan sheet), so a *plan* type is
# never assigned from full text — only unambiguous non-plan documents are.
_FULLTEXT_RULES: tuple[tuple[str, DocPageType], ...] = (
    ("LIGHTING FIXTURE SCHEDULE", DocPageType.FIXTURE_SCHEDULE),
    ("LUMINAIRE SCHEDULE", DocPageType.FIXTURE_SCHEDULE),
    ("PANEL SCHEDULE", DocPageType.PANEL_SCHEDULE),
    ("PANELBOARD SCHEDULE", DocPageType.PANEL_SCHEDULE),
    ("ONE LINE DIAGRAM", DocPageType.ONE_LINE_DIAGRAM),
    ("SINGLE LINE DIAGRAM", DocPageType.ONE_LINE_DIAGRAM),
    ("ELECTRICAL SPECIFICATION", DocPageType.SPECIFICATION),
    ("GENERAL NOTES", DocPageType.GENERAL_NOTES),
    ("SYMBOL LEGEND", DocPageType.LEGEND),
    ("ELECTRICAL LEGEND", DocPageType.LEGEND),
)

# Weighted keywords used as a soft, order-independent classification signal when
# neither the title band nor the full-text rules fire cleanly. Each keyword
# nudges the score of one page type; the best-scoring type wins if it clears a
# small margin. Kept deliberately small and readable.
_KEYWORD_SIGNALS: tuple[tuple[str, DocPageType, float], ...] = (
    ("luminaire", DocPageType.FIXTURE_SCHEDULE, 1.5),
    ("fixture type", DocPageType.FIXTURE_SCHEDULE, 1.5),
    ("mounting height", DocPageType.FIXTURE_SCHEDULE, 0.8),
    ("panelboard", DocPageType.PANEL_SCHEDULE, 1.2),
    ("circuit breaker", DocPageType.PANEL_SCHEDULE, 0.8),
    ("bus rating", DocPageType.PANEL_SCHEDULE, 1.0),
    ("aic", DocPageType.PANEL_SCHEDULE, 0.5),
    ("kva", DocPageType.ONE_LINE_DIAGRAM, 0.6),
    ("switchgear", DocPageType.ONE_LINE_DIAGRAM, 1.0),
    ("utility transformer", DocPageType.ONE_LINE_DIAGRAM, 1.0),
    ("scope of work", DocPageType.GENERAL_NOTES, 1.0),
    ("shall be", DocPageType.SPECIFICATION, 0.4),
    ("in accordance with", DocPageType.SPECIFICATION, 0.6),
    ("symbol", DocPageType.LEGEND, 0.5),
    ("abbreviation", DocPageType.LEGEND, 0.5),
    ("sheet index", DocPageType.COVER, 1.0),
    ("drawing index", DocPageType.COVER, 1.0),
)

# A real electrical sheet id carries a discipline letter (E5.1, E-1, ES01,
# ED2.1). REQUIRING the leading letter is what stops bare decimals from a busy
# title block ("3.0", "0.95", coded-note numbers) being mistaken for the sheet
# number. Ordered strongest-first: dotted-with-letter, then dot-less-with-letter.
_SHEET_NO_RE = re.compile(r"\b[A-Z]{1,3}-?\d{1,2}\.\d{1,2}[A-Z]?\b")
_SHEET_NO_ALT_RE = re.compile(r"\b(?:E|ES|EE|EP|EL|ED)-?\d{1,3}[A-Z]?\b")
# Absolute last resort: a bare dotted id with no discipline letter.
_SHEET_NO_BARE_RE = re.compile(r"\b\d{1,2}\.\d{1,2}[A-Z]?\b")

_NUMERIC_ONLY_RE = re.compile(r"^[A-Za-z]?\d+(\.\d+)?$")


# --------------------------------------------------------------------------- #
# Output data model (all JSON-serialisable via ``dataclasses.asdict``).       #
# --------------------------------------------------------------------------- #
@dataclass
class Region:
    """A rectangular region of interest on a page.

    Coordinates are given in BOTH frames so any downstream consumer can use the
    one it needs without re-deriving scale:
      * ``bbox_pt`` — PDF points ``(x, y, w, h)`` (native vector-geometry frame)
      * ``bbox_norm`` — page-fraction ``(x, y, w, h)`` in ``[0, 1]`` (rotation /
        DPI independent; the safest frame to persist)
    ``kind`` is ``"symbol"`` or ``"schedule"``; ``confidence`` is in ``[0, 1]``.
    """

    kind: str
    bbox_pt: tuple[float, float, float, float]
    bbox_norm: tuple[float, float, float, float]
    confidence: float
    detail: str = ""


@dataclass
class PageAnalysis:
    page_number: int
    page_index: int
    rotation: int
    sheet_number: str
    sheet_title: str
    page_type: str
    drawing_confidence: float
    symbol_regions: list[Region] = field(default_factory=list)
    schedule_regions: list[Region] = field(default_factory=list)
    # Supporting signals — exposed so a caller can audit *why* a page was typed
    # the way it was without re-running the analysis.
    signals: dict[str, Any] = field(default_factory=dict)


@dataclass
class DocumentAnalysis:
    project_name: str
    page_count: int
    analyzed_pages: int
    pages: list[PageAnalysis] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)

    def to_json(self, indent: int = 2) -> str:
        return json.dumps(self.to_dict(), indent=indent, default=str)


# --------------------------------------------------------------------------- #
# Rotation.                                                                    #
# --------------------------------------------------------------------------- #
def _detect_rotation(page: Page) -> int:
    """Best-effort render rotation (0 / 90 / 180 / 270) of the page raster.

    Two independent signals, cheapest first:

    1. **Word-box aspect** (always available): text set sideways produces word
       boxes that are taller than wide. A strong majority of tall boxes implies
       a 90/270 rotation. This alone cannot tell 90 from 270 or 0 from 180.
    2. **Ink-coverage refinement** (only when OpenCV is present): for each of the
       four rotations, project the embedded word boxes onto the rendered raster
       and measure how much dark ink falls under them. The correct rotation is
       the one that lands every word box on top of real text. This resolves the
       ambiguities signal (1) cannot.

    Falls back to ``0`` whenever there is no usable text or imaging stack — the
    analyzer never hard-depends on rotation being resolvable.
    """
    words = [w for w in (page.words or []) if str(w[4]).strip()]
    if not words:
        return 0

    if cv2 is not None and page.image is not None:
        try:
            return _rotation_by_ink(page, words)
        except Exception:  # pragma: no cover - defensive; fall through to geom
            logger.debug("rotation: ink refinement failed; using word geometry")

    # Geometry-only fallback: vertical-vs-horizontal word-box majority.
    vert = horiz = 0
    for x0, y0, x1, y1, _t in words:
        w, h = x1 - x0, y1 - y0
        if h > w * 1.3:
            vert += 1
        elif w > h * 1.3:
            horiz += 1
    return 90 if vert > horiz * 1.5 else 0


def _rotation_by_ink(page: Page, words: list) -> int:
    """Pick the rotation whose transformed word boxes cover the most dark ink.

    Self-contained re-implementation of the ink-coverage idea (the template
    matcher has an equivalent private helper, but this module must not depend on
    its internals). Read-only: nothing about ``page`` is mutated.
    """
    gray = cv2.cvtColor(page.image, cv2.COLOR_RGB2GRAY)
    H, W = gray.shape[:2]
    s = page.scale or 1.0

    def project(rot: int, px0, py0, px1, py1):
        def pt(px, py):
            if rot == 0:
                return px * s, py * s
            if rot == 90:
                return W - py * s, px * s
            if rot == 180:
                return W - px * s, H - py * s
            return py * s, H - px * s  # 270

        ax0, ay0 = pt(px0, py0)
        ax1, ay1 = pt(px1, py1)
        return min(ax0, ax1), min(ay0, ay1), max(ax0, ax1), max(ay0, ay1)

    best_rot, best_cov = 0, -1.0
    for rot in (0, 90, 180, 270):
        tot, n = 0.0, 0
        for x0, y0, x1, y1, _t in words:
            bx0, by0, bx1, by1 = project(rot, x0, y0, x1, y1)
            ix0, iy0 = int(max(0, bx0)), int(max(0, by0))
            ix1, iy1 = int(min(W, bx1)), int(min(H, by1))
            n += 1
            if ix1 - ix0 < 2 or iy1 - iy0 < 2:
                continue
            tot += float((gray[iy0:iy1, ix0:ix1] < 128).mean())
        cov = tot / max(1, n)
        if cov > best_cov:
            best_cov, best_rot = cov, rot
    return best_rot


# --------------------------------------------------------------------------- #
# Sheet number + title.                                                        #
# --------------------------------------------------------------------------- #
def _sheet_number(page: Page) -> str:
    """Best-effort sheet number (``E5.1``, ``E-1``) from the title band or text.

    Tries progressively weaker patterns so a real discipline-lettered id always
    beats a bare decimal picked up from body text or a coded-note callout.
    """
    sources = (getattr(page, "title_text", "") or "", page.text or "")
    for pattern in (_SHEET_NO_RE, _SHEET_NO_ALT_RE, _SHEET_NO_BARE_RE):
        for src in sources:
            m = pattern.search(src.upper())
            if m:
                return m.group(0)
    return ""


def _sheet_title(page: Page) -> str:
    """Descriptive sheet title.

    Prefers the title band ingestion already extracted (largest descriptive
    span, numbers stripped). Falls back to the first substantial, non-numeric
    line of embedded text when the band is empty (e.g. some raster sheets).
    """
    band = (getattr(page, "title_text", "") or "").strip()
    if band:
        return band[:120]
    for line in (page.text or "").splitlines():
        s = line.strip()
        if len(s) >= 4 and not _NUMERIC_ONLY_RE.match(s):
            return s[:120]
    return ""


# --------------------------------------------------------------------------- #
# Stage 1 — discipline detection (RC2).                                        #
# --------------------------------------------------------------------------- #
def _sheet_prefix_discipline(sheet_number: str) -> Discipline | None:
    """Discipline implied by a sheet-number prefix (``E5.1`` -> Electrical)."""
    m = _SHEET_PREFIX_RE.match((sheet_number or "").upper())
    if not m:
        return None
    prefix = m.group(1)
    for pref, disc in _SHEET_PREFIX_DISCIPLINE:  # 2-letter before 1-letter
        if prefix.startswith(pref):
            return disc
    return None


def _title_sheet_id(page: Page) -> str:
    """A sheet id read from the *title band* (the title block), preferred over
    the globally-detected sheet number for discipline purposes.

    The title band is the sheet's own id block, so its prefix is a reliable
    discipline signal — unlike the detected sheet number, which can be hijacked
    by a dotted cross-reference elsewhere in the body text (e.g. an electrical
    sheet ``E1-1`` whose body cites architectural sheet ``A0.2``)."""
    title = (getattr(page, "title_text", "") or "").upper()
    for pattern in (_SHEET_NO_RE, _SHEET_NO_ALT_RE, _SHEET_NO_BARE_RE):
        m = pattern.search(title)
        if m:
            return m.group(0)
    return ""


def _detect_discipline(
    page: Page, sheet_number: str
) -> tuple[Discipline, float, dict[str, Any]]:
    """Stage 1: determine the drawing discipline of a page.

    Combines two whole-word signals — discipline keywords (title band weighted
    above body text) and the sheet-number prefix — into a per-discipline score,
    and returns the winner with a normalised confidence in ``[0, 1]``. Returns
    :attr:`Discipline.UNKNOWN` (confidence 0) when no signal fires at all (e.g. a
    scanned sheet with no extractable text and no sheet id).
    """
    title_tokens = _word_tokens(getattr(page, "title_text", "") or "")
    full_tokens = _word_tokens(page.text or "")

    scores: dict[Discipline, float] = {}
    hits: list[str] = []
    for phrase, disc, wt in _DISCIPLINE_KEYWORDS:
        ptoks = _pt(phrase)
        # Title-band hits count for more than body-text hits; a phrase is scored
        # once (title takes precedence) so long specs cannot dominate by volume.
        if _phrase_present(title_tokens, ptoks):
            scores[disc] = scores.get(disc, 0.0) + wt * 1.5
            hits.append(f"title:{phrase}")
        elif _phrase_present(full_tokens, ptoks):
            scores[disc] = scores.get(disc, 0.0) + wt * 1.0
            hits.append(f"text:{phrase}")

    # Prefer the title-block id for the discipline prefix (authoritative, higher
    # weight); fall back to the detected sheet number when the title band carries
    # no id (weaker, since it can be a body cross-reference).
    title_id = _title_sheet_id(page)
    if title_id:
        prefix_src, prefix_wt = title_id, _TITLE_PREFIX_WEIGHT
    else:
        prefix_src, prefix_wt = sheet_number, _SHEET_PREFIX_WEIGHT
    prefix_disc = _sheet_prefix_discipline(prefix_src)
    if prefix_disc is not None:
        scores[prefix_disc] = scores.get(prefix_disc, 0.0) + prefix_wt
        hits.append(f"prefix:{prefix_src}->{prefix_disc.value}")

    dbg: dict[str, Any] = {
        "discipline_hits": hits,
        "discipline_scores": {d.value: round(v, 2) for d, v in scores.items()},
    }
    if not scores:
        return Discipline.UNKNOWN, 0.0, dbg

    best = max(scores, key=lambda d: scores[d])
    best_score = scores[best]
    second = sorted(scores.values(), reverse=True)
    margin = best_score - (second[1] if len(second) > 1 else 0.0)
    # Confidence blends absolute strength with separation from the runner-up.
    conf = max(0.0, min(1.0, 0.5 * min(1.0, best_score / 3.0) + 0.5 * min(1.0, margin / 2.0)))
    return best, round(conf, 3), dbg


# --------------------------------------------------------------------------- #
# Stage 2 — page-type classification (whole-word, discipline-gated).           #
# --------------------------------------------------------------------------- #
def _electrical_page_type(
    title_tokens: tuple[str, ...],
    full_tokens: tuple[str, ...],
    ndraw: int,
    nwords: int,
    signals: dict[str, Any],
) -> DocPageType:
    """Resolve the electrical taxonomy type from whole-word signals.

    Order of precedence unchanged from before — title rules, then non-plan
    full-text rules, then a weighted-keyword vote, then a vector/text density
    fallback — but every match is now whole-word (RC1), so "PLANNING" can never
    trigger the generic ``PLAN`` rule.
    """
    for kw, typ in _TITLE_RULES:
        if _phrase_present(title_tokens, _pt(kw)):
            signals["classified_by"] = f"title:{kw}"
            return typ

    for kw, typ in _FULLTEXT_RULES:
        if _phrase_present(full_tokens, _pt(kw)):
            signals["classified_by"] = f"fulltext:{kw}"
            return typ

    scores: dict[DocPageType, float] = {}
    hits: list[str] = []
    for kw, typ, wt in _KEYWORD_SIGNALS:
        c = _phrase_count(full_tokens, _pt(kw))
        if c:
            scores[typ] = scores.get(typ, 0.0) + wt * min(c, 3)
            hits.append(kw)
    if scores:
        best_type = max(scores, key=lambda t: scores[t])
        if scores[best_type] >= 1.5:
            signals["classified_by"] = "keywords"
            signals["keyword_hits"] = hits
            signals["keyword_scores"] = {t.value: round(v, 2) for t, v in scores.items()}
            return best_type

    if ndraw >= 3000 and nwords < 600:
        signals["classified_by"] = "density:plan"
        return DocPageType.ELECTRICAL_PLAN
    if nwords >= 1500:
        signals["classified_by"] = "density:specification"
        return DocPageType.SPECIFICATION

    signals["classified_by"] = "fallback:other"
    return DocPageType.OTHER


# Discipline-neutral document types a GENERAL-discipline sheet may still carry
# (an electrical set's cover/notes belong to the set even though their own
# discipline reads as "General").
_GENERAL_ALLOWED = frozenset(
    {DocPageType.COVER, DocPageType.GENERAL_NOTES}
)
# Below this drawing confidence a bare density-derived "plan" is not trusted.
_MIN_PLAN_CONFIDENCE = 0.35


def _classify_type(
    page: Page, sheet_number: str
) -> tuple[DocPageType, dict[str, Any]]:
    """Two-stage page classification (RC2).

    **Stage 1 — discipline.** :func:`_detect_discipline` decides whether the
    sheet is Electrical/Lighting/Power/Fire-Alarm/Low-Voltage (the electrical
    family), a non-electrical discipline, General, or Unknown.

    **Stage 2 — page type.** Only electrical-family sheets are run through the
    full electrical taxonomy. General sheets may still resolve to the
    discipline-neutral Cover / General Notes types. Every other discipline — and
    Unknown — returns :attr:`DocPageType.OTHER` rather than being forced into an
    electrical plan (RC2). A plan that survives only on a weak density signal is
    also downgraded to OTHER when its drawing confidence is low (requirement 3).

    Returns ``(type, signals)``; ``signals`` records both stages for audit. The
    JSON schema is unchanged — discipline is reported inside the free-form
    ``signals`` dict, not as a new field.
    """
    title_tokens = _word_tokens(getattr(page, "title_text", "") or "")
    full_tokens = _word_tokens(page.text or "")
    ndraw = len(page.drawings or [])
    nwords = len(page.words or [])

    discipline, disc_conf, disc_dbg = _detect_discipline(page, sheet_number)
    signals: dict[str, Any] = {
        "n_drawings": ndraw,
        "n_words": nwords,
        "n_text_chars": len(page.text or ""),
        "discipline": discipline.value,
        "discipline_confidence": disc_conf,
        **disc_dbg,
    }

    # Resolve the electrical-taxonomy candidate regardless, for auditing.
    raw_type = _electrical_page_type(
        title_tokens, full_tokens, ndraw, nwords, signals
    )
    signals["raw_page_type"] = raw_type.value

    # --- Stage 2 gating ------------------------------------------------------ #
    if discipline in _ELECTRICAL_FAMILY:
        final = raw_type
        # Low-confidence, density-only plan → OTHER (requirement 3).
        if (
            final in _PLAN_TYPES
            and signals.get("classified_by") == "density:plan"
            and _drawing_confidence(page, final) < _MIN_PLAN_CONFIDENCE
        ):
            signals["gated"] = "low_confidence_plan->other"
            final = DocPageType.OTHER
    elif discipline == Discipline.GENERAL:
        # Keep only discipline-neutral document types; never a plan/schedule.
        if raw_type in _GENERAL_ALLOWED:
            final = raw_type
        else:
            signals["gated"] = "general_non_document->other"
            final = DocPageType.OTHER
    else:
        # Architectural / Mechanical / Structural / Civil / Landscape / Unknown.
        signals["gated"] = f"non_electrical:{discipline.value}->other"
        final = DocPageType.OTHER

    return final, signals


# --------------------------------------------------------------------------- #
# Drawing confidence.                                                          #
# --------------------------------------------------------------------------- #
def _drawing_confidence(page: Page, page_type: DocPageType) -> float:
    """How strongly the page reads as a scaled drawing carrying installed devices.

    Independent of the type label so a caller can trust it even when typing is
    uncertain. Blends three normalised signals:
      * vector geometry density (plans are geometry-heavy);
      * a low text-to-geometry ratio (plans are not paragraphs of prose);
      * a type prior (an explicit plan title lifts the score, a schedule /
        specification / legend title suppresses it).
    """
    ndraw = len(page.drawings or [])
    nwords = len(page.words or [])

    geom = min(1.0, ndraw / 3000.0)
    # Text sparsity: many words relative to geometry pulls this toward 0.
    if ndraw <= 0:
        sparsity = 0.0
    else:
        ratio = nwords / float(ndraw)
        sparsity = max(0.0, 1.0 - min(1.0, ratio / 0.5))

    if page_type in _PLAN_TYPES:
        prior = 1.0
    elif page_type in (
        DocPageType.ONE_LINE_DIAGRAM,
        DocPageType.LEGEND,
        DocPageType.LIGHTING_LEGEND,
    ):
        prior = 0.5  # graphical, but not device-bearing plans
    elif page_type in (
        DocPageType.PANEL_SCHEDULE,
        DocPageType.FIXTURE_SCHEDULE,
        DocPageType.SPECIFICATION,
        DocPageType.GENERAL_NOTES,
        DocPageType.COVER,
    ):
        prior = 0.1
    else:
        prior = 0.4

    conf = 0.45 * geom + 0.25 * sparsity + 0.30 * prior
    return round(max(0.0, min(1.0, conf)), 3)


# --------------------------------------------------------------------------- #
# Region proposal (symbol + schedule).                                        #
# --------------------------------------------------------------------------- #
def _iter_items(page: Page):
    """Yield ``(op, bbox_pt)`` for every primitive on the page.

    ``bbox_pt`` is ``(x0, y0, x1, y1)`` in PDF points. Robust to the two shapes
    PyMuPDF emits: a per-item vertex list, or a path-level ``rect``.
    """
    for d in page.drawings or []:
        rect = d.get("rect")
        for it in d.get("items", []) or []:
            try:
                op = it[0]
                if op == "re":  # rectangle: it[1] is a fitz.Rect-like
                    r = it[1]
                    yield "re", (float(r[0]), float(r[1]), float(r[2]), float(r[3]))
                elif op == "l":  # line: two points
                    (x0, y0), (x1, y1) = it[1], it[2]
                    yield "l", (float(x0), float(y0), float(x1), float(y1))
                elif op in ("c", "qu", "cu"):  # curve / quad — use path rect
                    if rect is not None:
                        yield "c", (
                            float(rect[0]), float(rect[1]),
                            float(rect[2]), float(rect[3]),
                        )
            except Exception:
                continue


def _glyph_candidates(page: Page) -> list[tuple[float, float]]:
    """Centres (PDF points) of small, glyph-sized closed shapes.

    A symbol glyph on a sheet is roughly 6–72 pt on a side; anything smaller is
    a dimension dot / CAD anchor, anything larger is a border or title-block
    rectangle. This mirrors the *spirit* of the vector matcher's size gate
    (using the same default bounds) without importing it or its config, so this
    module stays standalone.
    """
    out: list[tuple[float, float]] = []
    for op, (x0, y0, x1, y1) in _iter_items(page):
        if op == "l":
            continue
        w, h = abs(x1 - x0), abs(y1 - y0)
        if w < 6.0 or h < 6.0:
            continue
        if w > 72.0 or h > 72.0:
            continue
        if max(w, h) / max(1e-3, min(w, h)) > 4.0:  # leader/dimension shape
            continue
        out.append(((x0 + x1) / 2.0, (y0 + y1) / 2.0))
    return out


def _ruling_lines(page: Page) -> list[tuple[float, float, float, float]]:
    """Horizontal / vertical ruling segments + rectangles — table structure."""
    out: list[tuple[float, float, float, float]] = []
    for op, (x0, y0, x1, y1) in _iter_items(page):
        bx0, by0, bx1, by1 = min(x0, x1), min(y0, y1), max(x0, x1), max(y0, y1)
        if op == "l":
            if abs(x1 - x0) < 1.0 or abs(y1 - y0) < 1.0:  # h/v ruling
                out.append((bx0, by0, bx1, by1))
        elif op == "re":
            out.append((bx0, by0, bx1, by1))
    return out


def _grid_cluster(
    points: list[tuple[float, float]],
    page_w: float,
    page_h: float,
    cell_pt: float,
    min_per_cell: int,
    min_cells: int,
) -> list[tuple[float, float, float, float, int]]:
    """Bin ``points`` into a coarse grid and connect dense neighbouring cells.

    Returns ``(x0, y0, x1, y1, count)`` bounding boxes (PDF points) of each
    connected blob of dense cells. A single, deliberately simple flood-fill over
    an occupancy grid — no OpenCV dependency, so it works everywhere.
    """
    if page_w <= 0 or page_h <= 0 or not points:
        return []
    ncx = max(1, int(page_w / cell_pt) + 1)
    ncy = max(1, int(page_h / cell_pt) + 1)
    counts: dict[tuple[int, int], int] = {}
    for px, py in points:
        cx = min(ncx - 1, max(0, int(px / cell_pt)))
        cy = min(ncy - 1, max(0, int(py / cell_pt)))
        counts[(cx, cy)] = counts.get((cx, cy), 0) + 1

    dense = {c for c, n in counts.items() if n >= min_per_cell}
    seen: set[tuple[int, int]] = set()
    regions: list[tuple[float, float, float, float, int]] = []
    for cell in dense:
        if cell in seen:
            continue
        # BFS flood-fill over 8-connected dense cells.
        stack = [cell]
        seen.add(cell)
        blob = [cell]
        while stack:
            cx, cy = stack.pop()
            for dx in (-1, 0, 1):
                for dy in (-1, 0, 1):
                    nb = (cx + dx, cy + dy)
                    if nb in dense and nb not in seen:
                        seen.add(nb)
                        stack.append(nb)
                        blob.append(nb)
        if len(blob) < min_cells:
            continue
        xs = [c[0] for c in blob]
        ys = [c[1] for c in blob]
        total = sum(counts[c] for c in blob)
        regions.append(
            (
                min(xs) * cell_pt,
                min(ys) * cell_pt,
                (max(xs) + 1) * cell_pt,
                (max(ys) + 1) * cell_pt,
                total,
            )
        )
    regions.sort(key=lambda r: r[4], reverse=True)
    return regions


def _to_region(
    kind: str,
    box: tuple[float, float, float, float, int],
    page_w: float,
    page_h: float,
    confidence: float,
    detail: str,
) -> Region:
    x0, y0, x1, y1, _n = box
    x0 = max(0.0, x0)
    y0 = max(0.0, y0)
    x1 = min(page_w, x1)
    y1 = min(page_h, y1)
    w, h = max(0.0, x1 - x0), max(0.0, y1 - y0)
    bbox_pt = (round(x0, 2), round(y0, 2), round(w, 2), round(h, 2))
    bbox_norm = (
        round(x0 / page_w, 4) if page_w else 0.0,
        round(y0 / page_h, 4) if page_h else 0.0,
        round(w / page_w, 4) if page_w else 0.0,
        round(h / page_h, 4) if page_h else 0.0,
    )
    return Region(
        kind=kind,
        bbox_pt=bbox_pt,
        bbox_norm=bbox_norm,
        confidence=round(confidence, 3),
        detail=detail,
    )


def _symbol_regions(page: Page) -> list[Region]:
    """Candidate regions where discrete symbol graphics cluster.

    Works on both worlds: a legend/schedule sheet packs many glyphs into a small
    table band, and a plan sheet scatters device glyphs across the drawing —
    both surface as dense glyph clusters. The confidence of each region scales
    with how many glyph candidates it holds.
    """
    pts = _glyph_candidates(page)
    if len(pts) < 4:
        return []
    boxes = _grid_cluster(
        pts, page.width, page.height,
        cell_pt=36.0, min_per_cell=2, min_cells=2,
    )
    regions: list[Region] = []
    for box in boxes[:8]:  # cap: top-8 densest clusters per page
        count = box[4]
        conf = min(1.0, 0.3 + count / 40.0)
        regions.append(
            _to_region("symbol", box, page.width, page.height, conf,
                       f"{count} glyph candidate(s)")
        )
    return regions


def _schedule_regions(page: Page) -> list[Region]:
    """Candidate regions occupied by tabular schedules.

    Schedules are grids of ruling lines and cell rectangles. We take the
    midpoints of ruling segments as the density signal, cluster them, and keep
    blobs backed by enough ruling to be a real table (not a lone border).
    """
    lines = _ruling_lines(page)
    if len(lines) < 8:
        return []
    mids = [((x0 + x1) / 2.0, (y0 + y1) / 2.0) for x0, y0, x1, y1 in lines]
    boxes = _grid_cluster(
        mids, page.width, page.height,
        cell_pt=48.0, min_per_cell=4, min_cells=4,
    )
    regions: list[Region] = []
    for box in boxes[:6]:
        count = box[4]
        conf = min(1.0, 0.35 + count / 60.0)
        regions.append(
            _to_region("schedule", box, page.width, page.height, conf,
                       f"{count} ruling segment(s)")
        )
    return regions


# --------------------------------------------------------------------------- #
# Per-page + document entry points.                                           #
# --------------------------------------------------------------------------- #
def analyze_page(page: Page) -> PageAnalysis:
    """Analyze a single ingested :class:`Page` (read-only) into a description."""
    sheet_number = _sheet_number(page)
    page_type, signals = _classify_type(page, sheet_number)
    rotation = _detect_rotation(page)
    analysis = PageAnalysis(
        page_number=page.number,
        page_index=page.index,
        rotation=rotation,
        sheet_number=sheet_number,
        sheet_title=_sheet_title(page),
        page_type=page_type.value,
        drawing_confidence=_drawing_confidence(page, page_type),
        symbol_regions=_symbol_regions(page),
        schedule_regions=_schedule_regions(page),
        signals={
            **signals,
            "blank": bool(page.blank),
            "duplicate_of": page.duplicate_of,
            "rotation": rotation,
        },
    )
    return analysis


def analyze_document(document: Document) -> DocumentAnalysis:
    """Analyze every page of an already-ingested :class:`Document`.

    Blank and duplicate pages are still reported (with their flags in
    ``signals``) so the caller sees a complete, gap-free page map, but region
    proposal is skipped for them (they carry nothing to locate).
    """
    pages: list[PageAnalysis] = []
    analyzed = 0
    for page in document.pages:
        if page.blank or page.duplicate_of is not None:
            pages.append(
                PageAnalysis(
                    page_number=page.number,
                    page_index=page.index,
                    rotation=0,
                    sheet_number=_sheet_number(page),
                    sheet_title=_sheet_title(page),
                    page_type=DocPageType.OTHER.value,
                    drawing_confidence=0.0,
                    signals={
                        "blank": bool(page.blank),
                        "duplicate_of": page.duplicate_of,
                        "skipped": "blank" if page.blank else "duplicate",
                    },
                )
            )
            continue
        pages.append(analyze_page(page))
        analyzed += 1

    result = DocumentAnalysis(
        project_name=document.project_name,
        page_count=document.page_count,
        analyzed_pages=analyzed,
        pages=pages,
    )
    logger.info(
        "document analyzer: %d/%d page(s) analyzed | types=%s",
        analyzed,
        document.page_count,
        [f"p{p.page_number}:{p.page_type}" for p in pages],
    )
    return result


def analyze_pdf(pdf_path: str, original_name: str = "drawing.pdf") -> DocumentAnalysis:
    """Standalone convenience: ingest ``pdf_path`` read-only, then analyze it.

    Uses the existing ingestion (rendering, hashing, vector/word extraction)
    without touching the pipeline. Nothing is written and no other stage runs.
    """
    document = ingest_pdf(pdf_path, fallback_name=original_name)
    return analyze_document(document)


# --------------------------------------------------------------------------- #
# CLI — ``python -m app.services.document_analyzer <file.pdf>``               #
# --------------------------------------------------------------------------- #
if __name__ == "__main__":  # pragma: no cover
    import sys

    logging.basicConfig(level=logging.INFO)
    if len(sys.argv) < 2:
        print("usage: python -m app.services.document_analyzer <file.pdf>")
        raise SystemExit(2)
    print(analyze_pdf(sys.argv[1]).to_json())
