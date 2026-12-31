"""Document / page discipline scope — may this drawing receive ELECTRICAL templates?

The defect this closes
----------------------
``LegendResult.canonical_vocabulary()`` returns ``DEFAULT_CLASSES ∪ legend classes``,
where ``DEFAULT_CLASSES`` is a hardcoded six-class electrical floor. That floor is
present on EVERY document, and four separate consumers act on it:

* ``vector_matcher`` — labels vector glyphs as those six classes;
* the global symbol-library supply — the repo library holds ``switch``,
  ``duplex outlet``, ``GFCI``, ``junction box`` and ``panel`` as verified/production
  with stored crops, so they are supplied to any drawing;
* the consultant supply;
* the canonical template fallback bank.

On a PLUMBING drawing set (74 pages, legend rows ``FLOOR SINK`` / ``LAVATORY`` /
``CHECK VALVE`` / ``COLD WATER PIPING``) that produced **1590 electrical
detections, none rejected** — junction box 475, switch 448, GFCI 285, duplex outlet
211, light fixture 134. Every one is a false positive, and a false positive is
worse than a zero count.

What this module does
---------------------
Establishes, from the document's own text, whether electrical scope is POSITIVELY
supported, and refuses electrical template supply when it is not. Never by
filename, never by a single keyword, and never by a brittle exact-word whitelist:
disciplines are scored from extensible evidence groups, so adding a discipline (or
a term) needs no change anywhere else.

Design notes
------------
* Evidence is counted on WHOLE normalised tokens/phrases, so "sink" cannot be
  matched inside "sinking" and "panel" cannot be matched inside "panelling".
* A term shared by several disciplines (``valve``, ``pump``, ``fixture``) carries
  less weight than a discriminative one (``receptacle``, ``lavatory``), because a
  shared term is weak evidence of discipline by definition.
* ``UNKNOWN`` is NOT treated as electrical (requirement 3). Absence of evidence is
  not evidence.
* A MIXED document keeps per-page scope, so an electrical sheet inside a
  multi-discipline set still works while a plumbing sheet in the same set does not.
"""
from __future__ import annotations

import logging
import os
import re
import time
from dataclasses import dataclass, field

logger = logging.getLogger(__name__)

ELECTRICAL = "ELECTRICAL"
NON_ELECTRICAL = "NON_ELECTRICAL"
MIXED = "MIXED"
UNKNOWN = "UNKNOWN"

# --- extensible discipline evidence ---------------------------------------- #
# Each discipline maps to (weight, terms). Adding a discipline or a term is a data
# change; no consumer needs to know about it. Weights encode how DISCRIMINATIVE a
# term is, not how common: a term that several trades use is weak evidence.
_STRONG, _MEDIUM, _WEAK = 3.0, 2.0, 1.0

DISCIPLINE_TERMS: dict[str, tuple[tuple[float, tuple[str, ...]], ...]] = {
    ELECTRICAL: (
        (_STRONG, (
            "receptacle", "duplex receptacle", "gfci", "panelboard", "switchboard",
            "load center", "junction box", "j-box", "luminaire", "lighting fixture",
            "light fixture", "occupancy sensor", "vacancy sensor", "photocell",
            "disconnect switch", "motor starter", "transformer", "conduit",
            "wireway", "raceway", "single pole switch", "three way switch",
            "branch circuit", "panel schedule", "lighting plan", "power plan",
            "electrical legend", "electrical symbols", "riser diagram",
            "fire alarm", "smoke detector", "exit sign", "emergency light",
            "low voltage", "data outlet", "telephone outlet",
        )),
        (_MEDIUM, (
            "electrical", "lighting", "circuit", "breaker", "voltage", "volts",
            "amps", "ampere", "kva", "awg", "wire", "wiring", "conductor",
            "grounding", "ground fault", "switch", "outlet", "panel", "feeder",
            "thermostat", "contactor", "relay", "dimmer", "photovoltaic",
        )),
        (_WEAK, ("power", "load", "phase", "device", "fixture", "sensor", "motor")),
    ),
    "PLUMBING": (
        (_STRONG, (
            "lavatory", "water closet", "floor sink", "floor drain", "bathtub",
            "hose bibb", "cleanout", "p-trap", "trap primer", "backflow preventor",
            "backflow preventer", "grease waste", "sanitary", "vent stack",
            "domestic water", "cold water", "hot water", "water heater",
            "plumbing", "sanitary waste", "storm drain", "expansion tank",
            "tempering valve", "gas piping", "shut-off valve",
        )),
        (_MEDIUM, ("piping", "pipe", "drain", "waste", "water", "sink", "toilet",
                   "urinal", "shower", "check valve", "gate valve", "riser pipe")),
        (_WEAK, ("valve", "fitting", "flow", "supply")),
    ),
    "MECHANICAL": (
        (_STRONG, ("ductwork", "diffuser", "air handler", "rooftop unit",
                   "vav box", "fan coil", "condensing unit", "hvac",
                   "supply air", "return air", "exhaust fan", "louver")),
        (_MEDIUM, ("duct", "cfm", "tonnage", "chiller", "boiler", "refrigerant",
                   "mechanical")),
        (_WEAK, ("air", "fan", "unit", "damper")),
    ),
    "ARCHITECTURAL": (
        (_STRONG, ("floor plan", "reflected ceiling", "door schedule",
                   "window schedule", "wall type", "partition type",
                   "finish schedule", "millwork", "casework")),
        (_MEDIUM, ("architectural", "elevation", "section", "door", "window",
                   "ceiling", "finish")),
        (_WEAK, ("plan", "detail", "room")),
    ),
}

# Absolute floor: a discipline needs this much weighted evidence before it is
# considered established at all. Prevents a single stray word deciding a document.
_MIN_ESTABLISHED = 12.0
# The leader must exceed the runner-up by this ratio to be sole discipline;
# otherwise the document is MIXED.
_DOMINANCE_RATIO = 1.6
# Electrical evidence required on a PAGE before that page may use electrical
# templates inside a MIXED document.
_MIN_PAGE_ELECTRICAL = 4.0

_TOKEN_RE = re.compile(r"[a-z0-9]+")

# --- raster text recovery -------------------------------------------------- #
# A drawing whose text was converted to vector paths (or scanned) yields ZERO
# embedded words, so discipline scoring has nothing to read and the document scores
# UNKNOWN — which then refuses electrical supply. Measured on a real 3-page set:
# 0 words embedded, but OCR of the RENDERED page at 180 degrees recovers
# "ELECTRICAL LEGEND", "LIGHTING PLAN", "POWER PLAN", "SWITCH BANK DETAIL".
#
# The orientation is DERIVED, never assumed: each sampled page is OCR'd at the four
# right-angle rotations and the one yielding the most legible evidence wins. Nothing
# about any particular drawing is encoded here.
_OCR_SAMPLE_PAGES = 2      # pages sampled to establish orientation + evidence
# Hard wall-clock budget for the whole recovery, mirroring the OCR/table budgets the
# pipeline already uses. OCR is the slowest thing here and a stalled backend must
# never hang an analysis: on timeout the recovery is abandoned and the document is
# scored on whatever it had, which is the safe direction (less evidence -> refuse
# electrical supply).
_OCR_BUDGET_SECONDS = float(os.getenv("SCOPE_OCR_BUDGET_SECONDS", "45"))
_OCR_MIN_WORDS = 6         # below this an orientation is not considered legible
_ROTATIONS = (0, 1, 2, 3)  # numpy rot90 counts


def _legibility(words: list[str]) -> int:
    """How much of an OCR result is real language rather than mojibake.

    Upside-down text still OCRs — it returns strings like 'NV1d' for "PLAN" — so a
    word count alone cannot choose the orientation. Counting alphabetic words of
    reasonable length does, because reversed glyph soup rarely forms them."""
    return sum(1 for w in words if len(w) >= 3 and w.isalpha())


def recover_page_text(page, *, rotations=_ROTATIONS) -> tuple[str, int, int]:
    """OCR a rendered page, choosing the orientation with the most legible text.

    Returns ``(text, rotation_degrees, legible_word_count)``. Empty on any failure —
    this is a best-effort enrichment and must never raise into an analysis."""
    try:
        import numpy as np
        from app.config import get_settings
        from app.services import ocr_engine
        from app.services.template_matcher import _to_gray
        # NOTE: no ocr_engine.ocr_available() pre-check here (CHANGE) — it
        # resolves the backend (PaddleOCR init) DIRECTLY on this thread, with no
        # timeout, and that init can stall for minutes (observed: a network call
        # PaddleOCR's constructor makes, hanging indefinitely on a slow/blocked
        # connection). ocr_image_with_timeout() below resolves the backend
        # inside its own guarded subprocess instead, so "no backend available"
        # still degrades to [] quickly — it just can never hang this thread.
        gray = _to_gray(page.image)
        per_call_timeout = get_settings().ocr_timeout_seconds
    except Exception:
        return "", 0, 0
    best_text, best_rot, best_score = "", 0, 0
    for k in rotations:
        try:
            img = np.ascontiguousarray(np.rot90(gray, k)) if k else gray
            # Hard wall-clock budget per rotation (CHANGE): a naked ocr_image()
            # call has no bound and can hang this request thread forever — the
            # _OCR_BUDGET_SECONDS deadline below only gets checked BETWEEN
            # pages/calls, so it never fires if a single call itself stalls.
            toks = ocr_engine.ocr_image_with_timeout(img, per_call_timeout) or []
        except Exception:
            continue
        words = [str(t.get("text", "")).strip() for t in toks]
        words = [w for w in words if w]
        score = _legibility(words)
        # Prefer the orientation that reads as language AND carries discipline
        # evidence, so a page of legible-but-irrelevant text cannot win over the
        # real content.
        joined = " ".join(words)
        evidence = sum(score_text(joined).values())
        combined = score + int(evidence)
        if combined > best_score and score >= _OCR_MIN_WORDS:
            best_text, best_rot, best_score = joined, k * 90, combined
    return best_text, best_rot, _legibility(best_text.split())


def _norm_tokens(text: str) -> list[str]:
    return _TOKEN_RE.findall(str(text or "").lower())


def _count_phrase(tokens: list[str], phrase: str) -> int:
    """Whole-token occurrences of ``phrase`` in ``tokens``.

    Whole-token matching is what stops "sink" matching inside "sinking" and
    "panel" inside "panelling" — a substring scan produced exactly those kinds of
    spurious hits in the legend row scorer."""
    want = _TOKEN_RE.findall(phrase.lower())
    if not want:
        return 0
    n, m = len(want), len(tokens)
    if n > m:
        return 0
    return sum(1 for i in range(m - n + 1) if tokens[i:i + n] == want)


def score_text(text: str) -> dict[str, float]:
    """Weighted evidence per discipline for one blob of text."""
    tokens = _norm_tokens(text)
    out: dict[str, float] = {}
    if not tokens:
        return out
    for discipline, groups in DISCIPLINE_TERMS.items():
        total = 0.0
        for weight, terms in groups:
            for term in terms:
                hits = _count_phrase(tokens, term)
                if hits:
                    # Diminishing returns: repetition of one term is weaker
                    # evidence than several distinct terms.
                    total += weight * (1.0 + min(hits - 1, 4) * 0.25)
        if total:
            out[discipline] = round(total, 2)
    return out


def top_terms(text: str, discipline: str, limit: int = 8) -> list[str]:
    """The discipline's terms actually present, for the evidence list."""
    tokens = _norm_tokens(text)
    found: list[tuple[float, str]] = []
    for weight, terms in DISCIPLINE_TERMS.get(discipline, ()):
        for term in terms:
            hits = _count_phrase(tokens, term)
            if hits:
                found.append((weight * hits, f"{term} x{hits}"))
    found.sort(reverse=True)
    return [t for _w, t in found[:limit]]


@dataclass
class PageScope:
    page_number: int
    scores: dict[str, float] = field(default_factory=dict)
    discipline: str = UNKNOWN
    electrical_evidence: float = 0.0
    electrical_allowed: bool = False

    def to_dict(self) -> dict:
        return {
            "page": self.page_number,
            "discipline": self.discipline,
            "scores": self.scores,
            "electrical_evidence": self.electrical_evidence,
            "electrical_allowed": self.electrical_allowed,
        }


@dataclass
class DocumentScope:
    classification: str = UNKNOWN
    # "embedded" when the discipline evidence came from the PDF's own text layer,
    # "raster_ocr" when it had to be recovered by OCR of the rendered page. Never
    # claim embedded extraction for something OCR produced.
    text_source: str = "embedded"
    recovered_rotation: int | None = None
    recovered_words: int = 0
    confidence: float = 0.0
    scores: dict[str, float] = field(default_factory=dict)
    evidence: list[str] = field(default_factory=list)
    negative_evidence: list[str] = field(default_factory=list)
    fallback_allowed: bool = False
    block_reason: str = ""
    pages: list[PageScope] = field(default_factory=list)

    def page_allows_electrical(self, page_number: int) -> bool:
        """Whether THIS page may use electrical templates.

        For a single-discipline ELECTRICAL document every page is allowed. For MIXED
        the decision is per page, so a plumbing sheet inside an electrical set does
        not receive electrical templates."""
        if self.classification == ELECTRICAL:
            return True
        if self.classification in (NON_ELECTRICAL, UNKNOWN):
            return False
        for p in self.pages:
            if p.page_number == page_number:
                return p.electrical_allowed
        return False

    def to_dict(self) -> dict:
        return {
            "classification": self.classification,
            "confidence": round(self.confidence, 3),
            "scores": self.scores,
            "evidence": self.evidence,
            "negative_evidence": self.negative_evidence,
            "fallback_allowed": self.fallback_allowed,
            "block_reason": self.block_reason,
            "text_source": self.text_source,
            "recovered_rotation": self.recovered_rotation,
            "recovered_words": self.recovered_words,
            "electrical_pages": [p.page_number for p in self.pages
                                 if p.electrical_allowed],
            "pages": [p.to_dict() for p in self.pages],
        }


def classify_document(document, legend=None, *, allow_ocr: bool = True
                      ) -> DocumentScope:
    """Establish the document's discipline scope from its own text.

    ``legend`` is optional; when a legend was parsed its rows are strong evidence
    of the discipline the drawing is actually about."""
    scope = DocumentScope()
    pages = list(getattr(document, "unique_pages", None)
                 or getattr(document, "pages", None) or [])
    if not pages:
        scope.block_reason = "document has no pages to assess"
        return scope

    # A document with no text layer at all cannot be scored from embedded text.
    # Recover it by OCR of the rendered pages, at the orientation the page itself
    # supports (requirement A). Sampled, because OCR is expensive and discipline
    # scoring needs enough text, not all of it.
    recovered: dict[int, str] = {}
    embedded_chars = sum(len(getattr(p, "text", "") or "") for p in pages)
    if allow_ocr and embedded_chars == 0:
        densest = sorted(pages, key=lambda p: len(getattr(p, "drawings", None) or []),
                         reverse=True)[:_OCR_SAMPLE_PAGES]
        rot_hint = None
        deadline = time.monotonic() + _OCR_BUDGET_SECONDS
        for page in densest:
            if time.monotonic() >= deadline:
                logger.warning(
                    "document scope | raster text recovery abandoned after %.0fs "
                    "budget; scoring on the evidence gathered so far",
                    _OCR_BUDGET_SECONDS)
                break
            # Once the orientation is known from the first page, the rest are OCR'd
            # at that orientation only — a quarter of the work.
            rots = _ROTATIONS if rot_hint is None else (rot_hint // 90,)
            text, rot, n = recover_page_text(page, rotations=rots)
            if text:
                recovered[getattr(page, "number", 0)] = text
                scope.recovered_words += n
                if rot_hint is None:
                    rot_hint = rot
                    scope.recovered_rotation = rot
        if recovered:
            scope.text_source = "raster_ocr"
            logger.info(
                "document scope | no embedded text — recovered %d legible word(s) by "
                "OCR at %s degrees from %d sampled page(s)",
                scope.recovered_words, scope.recovered_rotation, len(recovered))

    totals: dict[str, float] = {}
    all_text_parts: list[str] = []
    for page in pages:
        text = " ".join(filter(None, (
            getattr(page, "text", "") or "",
            getattr(page, "title_text", "") or "",
            getattr(page, "page_type", "") or "",
            recovered.get(getattr(page, "number", 0), ""))))
        all_text_parts.append(text)
        ps = PageScope(page_number=getattr(page, "number", 0), scores=score_text(text))
        ps.electrical_evidence = ps.scores.get(ELECTRICAL, 0.0)
        if ps.scores:
            ps.discipline = max(ps.scores.items(), key=lambda kv: kv[1])[0]
        scope.pages.append(ps)
        for k, v in ps.scores.items():
            totals[k] = round(totals.get(k, 0.0) + v, 2)

    # Legend rows are the most direct statement of what the drawing is about.
    if legend is not None:
        legend_text = " ".join(
            f"{getattr(e, 'raw_symbol', '')} {getattr(e, 'raw_description', '')}"
            for e in (getattr(legend, "entries", None) or []))
        for k, v in score_text(legend_text).items():
            totals[k] = round(totals.get(k, 0.0) + v * 1.5, 2)

    scope.scores = dict(sorted(totals.items(), key=lambda kv: kv[1], reverse=True))
    all_text = " ".join(all_text_parts)
    established = {k: v for k, v in scope.scores.items() if v >= _MIN_ESTABLISHED}

    if not established:
        scope.classification = UNKNOWN
        scope.confidence = 0.0
        scope.block_reason = (
            "no discipline reached the minimum evidence floor "
            f"({_MIN_ESTABLISHED}); absence of evidence is not evidence of "
            "electrical scope, so electrical template supply is refused")
    else:
        ranked = sorted(established.items(), key=lambda kv: kv[1], reverse=True)
        leader, lead_score = ranked[0]
        runner = ranked[1][1] if len(ranked) > 1 else 0.0
        dominant = lead_score >= runner * _DOMINANCE_RATIO
        elec = scope.scores.get(ELECTRICAL, 0.0)
        if leader == ELECTRICAL and dominant:
            scope.classification = ELECTRICAL
        elif elec >= _MIN_ESTABLISHED and not (leader == ELECTRICAL and dominant):
            scope.classification = MIXED
        else:
            scope.classification = NON_ELECTRICAL
        total = sum(scope.scores.values()) or 1.0
        scope.confidence = min(1.0, lead_score / total)

    scope.evidence = top_terms(all_text, ELECTRICAL)
    for other in scope.scores:
        if other != ELECTRICAL:
            scope.negative_evidence += [f"{other}: {t}"
                                        for t in top_terms(all_text, other, limit=5)]

    # --- the gate ---------------------------------------------------------- #
    if scope.classification == ELECTRICAL:
        scope.fallback_allowed = True
        for p in scope.pages:
            p.electrical_allowed = True
    elif scope.classification == MIXED:
        scope.fallback_allowed = True
        allowed = 0
        for p in scope.pages:
            p.electrical_allowed = (
                p.electrical_evidence >= _MIN_PAGE_ELECTRICAL
                and p.scores.get(ELECTRICAL, 0.0)
                >= max((v for k, v in p.scores.items() if k != ELECTRICAL),
                       default=0.0))
            allowed += bool(p.electrical_allowed)
        scope.block_reason = (
            f"MIXED document — electrical templates limited to the {allowed} page(s) "
            "with positive electrical evidence")
    else:
        scope.fallback_allowed = False
        for p in scope.pages:
            p.electrical_allowed = False
        if not scope.block_reason:
            lead = next(iter(scope.scores), "?")
            scope.block_reason = (
                f"document scope is {scope.classification} (leading discipline "
                f"{lead!r}) — electrical template supply refused so unrelated "
                "drawings cannot receive electrical symbols")

    logger.info(
        "document scope | %s (confidence %.2f) | scores=%s | fallback_allowed=%s%s",
        scope.classification, scope.confidence, scope.scores, scope.fallback_allowed,
        f" | {scope.block_reason}" if scope.block_reason else "")
    return scope
