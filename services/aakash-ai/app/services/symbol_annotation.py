"""Drawing-annotation identity resolution (S / S2 / S3 / S4 …).

Why this exists
---------------
A switch family is frequently drawn as ONE base glyph with a numeric annotation
beside it — ``S`` for a single pole, ``S3`` for a three-way, ``S4`` for a four-way.
The glyph alone cannot tell them apart, which is why sprint 2.2's attempt to
separate the variants by template shape failed (it produced 0 three-way, 0
four-way and misattributed 17 switches to DIMMER). The ANNOTATION is the evidence.

What this module does NOT do
----------------------------
It never infers a variant from the glyph, the score, the class name, or what some
other drawing happened to use. Two independent conditions must both hold before an
identity is changed:

1. **The current PDF's legend must define the annotation.** The mapping is built
   per run from the legend's own rows — there is no universal ``S3 == 3 WAY
   SWITCH`` table. A drawing whose legend says something else wins on its own
   drawing.
2. **The annotation must actually be written next to the symbol** on a plan sheet,
   within a conservative distance, and unambiguously.

Because the only tokens ever considered are the ones the legend itself defines,
unrelated nearby text — room numbers, circuit numbers, dimensions, panel tags,
sheet numbers — can never be attached: they are not in the vocabulary. That is a
structural guarantee rather than a tuning threshold.

If either condition fails the detection keeps the identity it already had and
``annotation`` stays ``None``. Nothing is guessed.
"""
from __future__ import annotations

import logging
import re
from dataclasses import dataclass, field

logger = logging.getLogger(__name__)

# An annotation is a short alphanumeric tag: a family letter (or letters) with an
# optional number/suffix. Deliberately narrow — this is what a legend symbol column
# and a drawing tag look like, and it is what stops a room number ("214") or a
# circuit ("LP-1-12") from being treated as one.
_ANNOT_RE = re.compile(r"^[A-Z]{1,3}[0-9]{0,2}[A-Z]?$")
# A "<n> WAY SWITCH"-shaped row: the legend's own wording tells us the variant
# number, and the family letter comes from the sibling row that has a bare letter.
_WAY_RE = re.compile(r"\b([0-9]{1,2})\s*[- ]?\s*WAY\b", re.I)

# How far from the symbol an annotation may sit, as a multiple of the detection
# box's mean side. A tag is drawn touching or immediately beside its glyph; beyond
# roughly one symbol-width away the association stops being evidence and starts
# being proximity. Conservative on purpose.
_MAX_DISTANCE_FACTOR = 1.6
# A second candidate this much closer than the winner makes the association
# ambiguous, and an ambiguous association is dropped rather than resolved.
_AMBIGUITY_MARGIN = 1.25


@dataclass
class AnnotationMatch:
    """One annotation associated with one detection."""

    annotation: str
    annotation_bbox: list[float]
    symbol_bbox: list[float]
    distance: float
    confidence: float
    legend_symbol_id: str = ""
    legend_display_name: str = ""

    def to_dict(self) -> dict:
        return {
            "annotation": self.annotation,
            "annotation_bbox": [round(v, 1) for v in self.annotation_bbox],
            "symbol_bbox": [round(v, 1) for v in self.symbol_bbox],
            "distance": round(self.distance, 1),
            "confidence": round(self.confidence, 3),
            "legend_symbol_id": self.legend_symbol_id,
            "legend_display_name": self.legend_display_name,
        }


@dataclass
class AnnotationMap:
    """The run's annotation → legend symbol mapping, derived from ITS legend."""

    by_token: dict = field(default_factory=dict)      # "S3" -> LegendSymbol
    ambiguous: set = field(default_factory=set)       # tokens >1 row claims
    derived: dict = field(default_factory=dict)       # token -> how it was derived

    def __bool__(self) -> bool:
        return bool(self.by_token)

    def tokens(self) -> set:
        return set(self.by_token)

    def resolve(self, token: str):
        t = _norm_token(token)
        if not t or t in self.ambiguous:
            return None
        return self.by_token.get(t)

    def to_dict(self) -> dict:
        return {
            "tokens": {k: {"legend_symbol_id": v.id, "display_name": v.display_name,
                           "derived_from": self.derived.get(k, "")}
                       for k, v in sorted(self.by_token.items())},
            "ambiguous_tokens": sorted(self.ambiguous),
        }


def _norm_token(text: str) -> str:
    return re.sub(r"[^A-Z0-9]", "", str(text or "").upper())


def is_annotation_token(text: str) -> bool:
    """Whether a string looks like a symbol tag rather than ordinary drawing text."""
    t = _norm_token(text)
    return bool(t) and bool(_ANNOT_RE.match(t))


def build_annotation_map(vocabulary) -> AnnotationMap:
    """Derive this run's annotation vocabulary from the drawing's OWN legend.

    Two legend-evidenced sources, in this order:

    1. **The legend's symbol column.** A row whose symbol column is a tag (``S3``)
       maps that tag to that row. This is direct evidence and needs no inference.
    2. **A "<n> WAY" row combined with the family letter.** North Face's legend
       parses "3 WAY SWITCH 48\\"" as ``symbol='3', description='WAY SWITCH'`` — the
       row states the variant number but not the tag. When a sibling row in the SAME
       family supplies a bare family letter (``S`` for switch), the tag ``S3`` is
       composed from the two. Still legend-derived: both halves come from this
       drawing's legend, and no cross-drawing table is consulted.

    A token that two rows would claim is recorded as ambiguous and never resolves.
    """
    out = AnnotationMap()
    syms = list(getattr(vocabulary, "symbols", []) or [])

    # --- family letters: a row whose symbol column is a bare letter ----------- #
    # e.g. symbol "S" on the row that describes the plain switch.
    family_letter: dict[str, str] = {}          # canonical family word -> letter
    for s in syms:
        tok = _norm_token(getattr(s, "source_row", "").split()[0]
                          if getattr(s, "source_row", "") else "")
        for alias in list(getattr(s, "aliases", []) or []) + [tok]:
            a = _norm_token(alias)
            if a and len(a) <= 2 and a.isalpha():
                head = (s.display_name or "").upper().split()
                if head:
                    family_letter.setdefault(head[-1], a)

    def _claim(token: str, sym, how: str) -> None:
        t = _norm_token(token)
        if not t or not is_annotation_token(t):
            return
        prior = out.by_token.get(t)
        if prior is not None and prior.id != sym.id:
            out.ambiguous.add(t)
            logger.info("annotation map | token %r claimed by more than one legend "
                        "row (%r and %r) — it will never resolve",
                        t, prior.display_name, sym.display_name)
            return
        out.by_token[t] = sym
        out.derived[t] = how

    # 1. direct: the legend's own symbol column
    for s in syms:
        for alias in getattr(s, "aliases", []) or []:
            a = _norm_token(alias)
            if a and is_annotation_token(a) and any(c.isdigit() for c in a):
                _claim(a, s, "legend symbol column")

    # 2. composed: "<n> WAY ..." + the family letter from a sibling row
    for s in syms:
        m = _WAY_RE.search(s.display_name or "")
        if not m:
            continue
        n = m.group(1)
        words = (s.display_name or "").upper().split()
        letter = next((family_letter[w] for w in reversed(words)
                       if w in family_letter), None)
        if letter:
            _claim(f"{letter}{n}", s, f"'{n} WAY' + family letter {letter!r}")

    for t in out.ambiguous:
        out.by_token.pop(t, None)
    if out.by_token:
        logger.info("annotation map | %d token(s) defined by THIS drawing's legend: %s",
                    len(out.by_token),
                    {k: v.display_name for k, v in sorted(out.by_token.items())})
    return out


def _bbox_tuple(b) -> tuple[float, float, float, float]:
    if hasattr(b, "x"):
        return float(b.x), float(b.y), float(b.w), float(b.h)
    return float(b[0]), float(b[1]), float(b[2]), float(b[3])


def _gap(a: tuple, b: tuple) -> float:
    """Edge-to-edge distance between two boxes (0 when they touch/overlap)."""
    ax, ay, aw, ah = a
    bx, by, bw, bh = b
    dx = max(0.0, max(bx - (ax + aw), ax - (bx + bw)))
    dy = max(0.0, max(by - (ay + ah), ay - (by + bh)))
    return (dx * dx + dy * dy) ** 0.5


def find_annotation(symbol_bbox, words, amap: AnnotationMap) -> AnnotationMatch | None:
    """The annotation written beside ``symbol_bbox``, or ``None``.

    ``words`` is the page's ``(x0, y0, x1, y1, text)`` list — the same word boxes the
    template builder uses, so no new extraction is introduced.

    Only tokens the legend defines are ever considered, so unrelated nearby text
    cannot be attached. Beyond that: the tag must sit within
    ``_MAX_DISTANCE_FACTOR`` symbol-widths, and if a second candidate is nearly as
    close the association is dropped as ambiguous.
    """
    if not amap or not words:
        return None
    sx, sy, sw, sh = _bbox_tuple(symbol_bbox)
    if sw <= 0 or sh <= 0:
        return None
    limit = _MAX_DISTANCE_FACTOR * ((sw + sh) / 2.0)
    sbox = (sx, sy, sw, sh)

    cands: list[tuple[float, str, tuple]] = []
    for (x0, y0, x1, y1, text) in words:
        tok = _norm_token(text)
        if not tok or tok not in amap.by_token:
            continue
        wbox = (float(x0), float(y0), float(x1 - x0), float(y1 - y0))
        dist = _gap(sbox, wbox)
        if dist <= limit:
            cands.append((dist, tok, wbox))
    if not cands:
        return None
    cands.sort(key=lambda c: c[0])
    best = cands[0]
    # Ambiguity: a rival token of a DIFFERENT identity nearly as close.
    rivals = [c for c in cands[1:] if c[1] != best[1]]
    if rivals and rivals[0][0] <= best[0] * _AMBIGUITY_MARGIN:
        logger.info("annotation | %r and %r are both beside the symbol at %s — "
                    "ambiguous, no annotation assigned",
                    best[1], rivals[0][1], [round(v) for v in sbox])
        return None

    sym = amap.resolve(best[1])
    if sym is None:
        return None
    # Confidence falls off with distance: touching the glyph is the strongest
    # evidence. Derived from the measured gap, not invented.
    conf = round(max(0.5, 1.0 - (best[0] / max(1e-6, limit)) * 0.5), 3)
    return AnnotationMatch(
        annotation=best[1], annotation_bbox=list(best[2]), symbol_bbox=list(sbox),
        distance=best[0], confidence=conf,
        legend_symbol_id=sym.id, legend_display_name=sym.display_name)


def resolve_identities(detections, page_words: dict, amap: AnnotationMap,
                       vocabulary=None) -> dict:
    """Apply annotation evidence to a run's detections, in the required order.

    Resolution order (item 5), highest priority first:

    1. an exact ``legend_symbol_id`` the detection already carries from its
       template — never overridden;
    2. an explicit drawing annotation that this legend maps;
    3. otherwise unchanged (the deterministic legend alias / legacy class the
       detection already has, or unresolved).

    Returns a report; ``detections`` are updated in place. A drawing with no
    annotations, or a legend that defines none, is a complete no-op.
    """
    report = {"map": amap.to_dict() if amap else {"tokens": {}},
              "resolved": 0, "already_identified": 0, "no_annotation": 0,
              "matches": []}
    if not amap:
        report["no_annotation"] = len(detections)
        return report
    for d in detections:
        if getattr(d, "legend_symbol_id", ""):
            report["already_identified"] += 1
            continue
        words = page_words.get(d.page) or []
        m = find_annotation(d.bbox, words, amap)
        if m is None:
            report["no_annotation"] += 1
            continue
        d.legend_symbol_id = m.legend_symbol_id
        d.annotation = m.annotation
        if getattr(d, "name", None) and m.legend_display_name:
            d.name = m.legend_display_name
        report["resolved"] += 1
        report["matches"].append({"page": d.page, **m.to_dict()})
    if report["resolved"]:
        logger.info("annotation | resolved %d detection(s) from drawing annotations "
                    "(%d already identified, %d had none)",
                    report["resolved"], report["already_identified"],
                    report["no_annotation"])
    return report
