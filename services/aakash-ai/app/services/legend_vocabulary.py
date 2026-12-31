"""Run-scoped symbol vocabulary, derived from the UPLOADED DRAWING'S OWN LEGEND.

The problem this fixes
----------------------
``LegendResult.canonical_vocabulary`` answers a different question than the one
the output needs. It returns::

    DEFAULT_CLASSES ∪ {classify_text(row) for row in legend.entries}

which has three consequences that make the legend NOT the source of truth:

1. It **starts from a hardcoded six-class list** (``DEFAULT_CLASSES``: switch,
   duplex outlet, GFCI, light fixture, panel, junction box), so those six are in
   every drawing's vocabulary whether or not its legend defines them.
2. It **drops any legend row the fixed vocabulary cannot classify**.
   ``classify_text`` only ever returns one of ~28 hardcoded canonicals, so a
   legitimate row like ``MOTOR - 1 PHASE``, ``EV CHARGER`` or
   ``LTG FIXTURE - TYPE A`` resolves to ``None`` and vanishes.
3. It **discards the consultant's own terminology**, collapsing
   ``LTG FIXTURE - TYPE A`` into ``light fixture`` with no way to recover what the
   legend actually said.

And separately: the response's symbol list is built by grouping DETECTIONS, so a
legend symbol with zero validated detections cannot appear at all — count 0 is
indistinguishable from "not in this drawing's vocabulary".

What this module does
---------------------
Builds a :class:`LegendSymbol` per legitimate legend row, keeping BOTH the
legend's own wording (``display_name``) and a canonical/normalised form, and
admitting rows the fixed vocabulary does not know. The pipeline then constructs
the output symbol list as ``legend vocabulary ⊎ detected counts``, so a legend
symbol with no detections is reported with ``count: 0`` rather than omitted.

Deliberate boundaries
---------------------
* ``canonical_vocabulary()`` is NOT modified. It gates template supply, the Vision
  allow-list and the vector matcher; widening it would change detection behaviour
  and every frozen baseline. This module only decides what the OUTPUT vocabulary
  is, which is exactly what requirement 3/16 asks for.
* Nothing here counts anything. Detection determines COUNT; the legend determines
  WHAT EXISTS. Those two are kept strictly separate.
* Extraction reuses the existing legend parser and its row scorer — no second
  legend implementation, and no re-parse: the pipeline builds this once per run.
"""
from __future__ import annotations

import hashlib
import logging
import re
from dataclasses import dataclass, field
from typing import Any

from app.services.legend_detector import (
    CANONICAL_CLASSES,
    _has_electrical_signal,
    _is_electrical_symbol,
    _is_recognised_device,
    _looks_like_metadata,
    _looks_like_prose,
    _looks_like_symbol,
    _normalize_description,
    _phrase_matches,
    _score_row,
    _tokens,
    classify_text,
)

logger = logging.getLogger(__name__)

_SLUG_RE = re.compile(r"[^a-z0-9]+")

# A row must clear this to become part of the run's VOCABULARY. It is a stricter
# bar than the one template extraction uses (``_score_row`` at the parser's own
# accept threshold), and deliberately so: a marginal row is still worth trying to
# extract a template from, but publishing it as a symbol in the takeoff is a much
# stronger claim. Measured against a real 7-page drawing this is what separates
# the 28 genuine device rows from title-block residue ('sf', 'f', 'before',
# 'symbol description unless noted otherwise').
_VOCAB_SCORE_MIN = 3.0


def _normalize(text: str) -> str:
    """Lower-cased, punctuation-folded form used for matching. Keeps every word —
    it never substitutes a different device name."""
    return " ".join(_SLUG_RE.sub(" ", str(text or "").lower()).split())


def _symbol_id(normalized: str) -> str:
    """Deterministic id, so the same legend row gets the same id across runs."""
    return "lsym_" + hashlib.sha1(normalized.encode("utf-8")).hexdigest()[:10]


@dataclass
class LegendSymbol:
    """One symbol the uploaded drawing's legend defines.

    ``display_name`` is the legend's own wording and is what the output shows.
    ``canonical_name`` is the takeoff class when the row maps to a known one, and
    otherwise the display name itself — a row is never dropped for being unknown,
    and never silently renamed to a different device (requirement 6).
    """

    id: str
    canonical_name: str
    display_name: str
    normalized_name: str
    aliases: list[str] = field(default_factory=list)
    legend_page: int | None = None
    legend_bbox: list[float] | None = None
    template_path: str | None = None
    template_quality: float | None = None
    extraction_confidence: float = 0.0
    source: str = "legend"
    run_id: str = ""
    # True when the fixed takeoff vocabulary recognised this row. False means the
    # symbol came from THIS drawing's legend alone — which is legitimate and must
    # still reach the output (requirement 11/23).
    known_class: bool = False
    source_row: str = ""

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "canonical_name": self.canonical_name,
            "display_name": self.display_name,
            "normalized_name": self.normalized_name,
            "aliases": sorted(self.aliases),
            "legend_page": self.legend_page,
            "legend_bbox": self.legend_bbox,
            "template_path": self.template_path,
            "template_quality": self.template_quality,
            "extraction_confidence": round(float(self.extraction_confidence), 3),
            "source": self.source,
            "run_id": self.run_id,
            "known_class": self.known_class,
            "source_row": self.source_row,
        }


class RunVocabulary:
    """The complete set of symbols THIS run's legend defines."""

    def __init__(self, symbols: list[LegendSymbol], *, legend_page: int | None = None,
                 rejected_rows: list[dict] | None = None,
                 ambiguous_rows: list[dict] | None = None, run_id: str = "") -> None:
        self.symbols = symbols
        self.legend_page = legend_page
        self.run_id = run_id
        self.rejected_rows = rejected_rows or []
        # Reported, never counted: a row that looks electrical but has no credible
        # symbol column. Surfacing it is the point — it is neither silently dropped
        # nor silently promoted to a symbol.
        self.ambiguous_rows = ambiguous_rows or []
        self._by_norm = {s.normalized_name: s for s in symbols}
        # Canonical index, built with the SAME ambiguity rule as the detector index
        # below: several rows can adopt one canonical class (DIMMER and SINGLE POLE
        # SWITCH both canonicalise towards "switch"), and returning whichever was
        # seen first would attribute a detection — and any human correction made
        # from it — to an arbitrary legend row. A wrong id is worse than none.
        canon_counts: dict[str, int] = {}
        canon_first: dict[str, LegendSymbol] = {}
        for s in symbols:
            key = _normalize(s.canonical_name)
            if not key:
                continue
            canon_counts[key] = canon_counts.get(key, 0) + 1
            canon_first.setdefault(key, s)
        self._by_canon: dict[str, LegendSymbol] = {
            k: v for k, v in canon_first.items() if canon_counts[k] == 1}
        self.ambiguous_canonicals = {k for k, n in canon_counts.items() if n > 1}
        # Detections are named by ``_normalize_description(legend row)``, which is a
        # LOSSY map: "3 WAY SWITCH", "4 WAY SWITCH" and "DIMMER" all normalise to
        # "switch". Indexing that map lets a detection find its legend row — but
        # only when exactly ONE row normalises to it. Where several do, the
        # attribution is genuinely ambiguous and the index deliberately holds
        # nothing rather than picking arbitrarily.
        counts: dict[str, int] = {}
        first: dict[str, LegendSymbol] = {}
        for s in symbols:
            key = _normalize(_normalize_description(s.display_name))
            if not key:
                continue
            counts[key] = counts.get(key, 0) + 1
            first.setdefault(key, s)
        self._by_device_norm = {k: v for k, v in first.items() if counts[k] == 1}
        self.ambiguous_device_norms = {k for k, n in counts.items() if n > 1}

    def _reindex(self) -> None:
        """Rebuild the lookup indexes after :meth:`register_row` adds a symbol."""
        RunVocabulary.__init__(
            self, self.symbols, legend_page=self.legend_page,
            rejected_rows=self.rejected_rows, ambiguous_rows=self.ambiguous_rows,
            run_id=self.run_id)

    def __len__(self) -> int:
        return len(self.symbols)

    def __bool__(self) -> bool:
        return bool(self.symbols)

    def match(self, name: str) -> LegendSymbol | None:
        """The legend symbol a DETECTION belongs to.

        Tried in order: the exact normalised legend wording, the canonical class,
        and finally the known-class mapping of the detected name — so a detection
        the matcher labelled ``light fixture`` is tied back to the legend row that
        produced it even when that row reads ``LTG FIXTURE - TYPE A``."""
        norm = _normalize(name)
        if not norm:
            return None
        hit = self._by_norm.get(norm) or self._by_canon.get(norm)
        if hit is not None:
            return hit
        # The detector's own naming, when it is unambiguous.
        hit = self._by_device_norm.get(_normalize(_normalize_description(name)))
        if hit is not None:
            return hit
        cls = classify_text(norm)
        if cls:
            return self._by_canon.get(_normalize(cls))
        return None

    def match_legend_row(self, row_text: str) -> "LegendSymbol | None":
        """The legend symbol a LEGEND ROW TEXT denotes — for template provenance.

        Deliberately separate from :meth:`match`, and deliberately much stricter.
        ``match`` may fall back to the canonical CLASS of a detected name, which is
        right for a detection but catastrophic here: the class of "DIMMER" is
        "switch", so a switch-family row text that failed an exact lookup would be
        attributed to the DIMMER row. That is the post-hoc guessing this must not do
        — and it is what produced 'switch' -> 'DIMMER' before this method existed.

        Two deterministic rules only, both with an ambiguity guard:

        1. exact match on the normalised text;
        2. containment — the row text and a symbol's normalised name are a prefix of
           one another. This exists because the two texts come from DIFFERENT parses
           of the same legend: the vocabulary reads text lines
           ("TELEPHONE OUTLET"), the template builder reads clustered word boxes
           ('TELEPHONE OUTLET 18" E'). Applied ONLY when exactly one symbol
           qualifies.

        Anything else returns ``None`` and the template is recorded as unresolved.
        """
        norm = _normalize(row_text)
        if not norm:
            return None
        hit = self._by_norm.get(norm)
        if hit is not None:
            return hit
        cands = [s for s in self.symbols
                 if s.normalized_name and (norm.startswith(s.normalized_name + " ")
                                           or s.normalized_name.startswith(norm + " ")
                                           or norm == s.normalized_name)]
        if len(cands) == 1:
            return cands[0]
        if len(cands) > 1:
            # Prefer a unique LONGEST containment (the most specific row) and give
            # up when even that is tied — never pick arbitrarily.
            longest = max(len(c.normalized_name) for c in cands)
            best = [c for c in cands if len(c.normalized_name) == longest]
            if len(best) == 1:
                return best[0]
        return None

    def register_row(self, row_text: str, *, page: int | None = None,
                     row_index: int = -1, text_source: str = "embedded",
                     ) -> "LegendSymbol | None":
        """Resolve a legend row to a symbol, ADDING it when the vocabulary lacks it.

        This closes the real root cause of unmapped detections. The vocabulary is
        built from ``detect_legend``'s TEXT-LINE parse; the template builder reads
        the legend through an independent WORD-BOX cluster. Both are the same legend,
        but their row strings differ ("TELEPHONE OUTLET" vs 'TELEPHONE OUTLET 18\" E',
        and whole receptacle variants appear in one parse and not the other), so a
        template frequently had no row to point at.

        Registering the builder's own row makes the vocabulary the union of both
        parses — the row IS a legend row, so this adds information rather than
        inventing it. Every candidate goes through the SAME acceptance gate as the
        initial build, so note and title-block text is still refused; a refused row
        returns ``None`` and its template is recorded as unresolved.
        """
        hit = self.match_legend_row(row_text)
        if hit is not None:
            return hit
        from app.services.legend_detector import LegendEntry, _normalize_description
        text = " ".join(str(row_text or "").split())
        if not text:
            return None
        entry = LegendEntry(
            symbol_text="", description=_normalize_description(text),
            raw_symbol="", raw_description=text, source_line=text,
            row_index=row_index)
        verdict, display, reason = classify_row(entry, text_source=text_source)
        if verdict != ACCEPTED:
            (self.rejected_rows if verdict == REJECTED else self.ambiguous_rows).append(
                {"row": text, "reason": f"{reason} (template-builder row)",
                 "display": display})
            return None
        norm = _normalize(display)
        if not norm:
            return None
        existing = self._by_norm.get(norm)
        if existing is not None:
            return existing
        rec = LegendSymbol(
            id=_symbol_id(norm), canonical_name=canonical_for(display),
            display_name=display, normalized_name=norm,
            source=text_source if text_source != "embedded" else "legend",
            legend_page=page if page is not None else self.legend_page,
            extraction_confidence=round(min(1.0, entry.score / 5.0), 3)
            if entry.score else 0.5,
            run_id=self.run_id,
            known_class=_is_recognised_device(display), source_row=text)
        self.symbols.append(rec)
        self._by_norm[norm] = rec
        self._reindex()
        logger.info("run vocabulary | registered legend row from the template "
                    "builder: %r", display)
        return rec

    def names(self) -> list[str]:
        """Every display name, legend order preserved."""
        return [s.display_name for s in self.symbols]

    def to_dict(self) -> dict[str, Any]:
        return {
            "legend_page": self.legend_page,
            "symbol_count": len(self.symbols),
            "known_classes": sum(1 for s in self.symbols if s.known_class),
            "new_classes": sum(1 for s in self.symbols if not s.known_class),
            "symbols": [s.to_dict() for s in self.symbols],
            "rejected_rows": self.rejected_rows,
            "ambiguous_rows": self.ambiguous_rows,
            # Detector class names that several legend rows collapse onto, so a
            # detection of them cannot be attributed to one row. Reported because
            # it is the honest reason some detections carry no legend id.
            "ambiguous_device_names": sorted(self.ambiguous_device_norms),
        }


def _row_text(entry) -> tuple[str, str]:
    return (str(getattr(entry, "symbol_text", "") or "").strip(),
            str(getattr(entry, "description", "") or "").strip())


ACCEPTED = "accepted"
AMBIGUOUS = "ambiguous"
REJECTED = "rejected"

# Function words that begin a CONTINUATION of a previous line rather than a device
# name. "TO 24V SYSTEM" and "OF AREA VACANCY" are the tails of sentences, not rows.
_FRAGMENT_LEAD: frozenset[str] = frozenset({
    "to", "of", "for", "with", "and", "or", "in", "on", "at", "by", "from",
    "wire", "type", "per", "as", "the", "a", "an", "is", "are", "when", "after",
    "nearest", "existing", "provide", "install", "refer", "see", "all", "each",
})

# A leading section/clause number ("7.1.", "3.") marks a specification or general
# note, never a legend row.
_SECTION_RE = re.compile(r"^\d+(?:\.\d+)*\.")
# A leading mounting height / dimension ("12'-0\"", "48\"") means the text is the
# tail of a row, not its name.
_DIMENSION_LEAD_RE = re.compile(r"^\d+\s*['\"]")


def _has_column_gap(line: str) -> bool:
    """True when the line holds SEVERAL legend rows side by side (a 2+ space
    column gap). Such a line must never be adopted whole — that would merge two
    different symbols into one name."""
    return bool(re.search(r"\S\s{2,}\S", line or ""))


def row_display_name(entry) -> str:
    """The legend's own wording for a row, repairing a mis-split description.

    ``_ROW_RE`` peels a leading token into the symbol column, and on real legends
    that token is frequently part of the DESCRIPTION rather than a glyph or tag.
    Measured on a real drawing::

        line 'DUPLEX RECEPTACLE, 3 WIRE GROUND TYPE, CONTROL W/OCCUPANCY'
          -> sym='3'  desc='WIRE GROUND TYPE, CONTROL W/OCCUPANCY'

    Publishing ``desc`` alone would put "wire ground type, control w/occupancy" in
    the takeoff and lose a real receptacle row. So when the row is a fragment of a
    single-column line, the LINE is the legend's wording and is used instead.
    """
    raw = (getattr(entry, "raw_description", "") or "").strip()
    line = (getattr(entry, "source_line", "") or "").strip()
    sym = (getattr(entry, "raw_symbol", "") or "").strip()
    if not raw:
        return line or sym
    if not line or line == raw or _has_column_gap(line):
        return raw
    # The row is a fragment of a longer single-column line -> the line is the name,
    # provided it is still row-shaped rather than a paragraph.
    if len(line.split()) <= 12:
        return line
    return raw


def classify_row(entry, *, text_source: str = "embedded") -> tuple[str, str, str]:
    """Three-way classification of a parsed legend row (requirement 3).

    Returns ``(verdict, display_name, reason)`` where verdict is ``accepted`` /
    ``ambiguous`` / ``rejected``. Nothing is ever silently turned into a symbol,
    and nothing legitimate is silently dropped — an unresolvable row becomes
    ``ambiguous`` and is reported for review.

    The signals are the ones actually available on a parsed row: the repaired
    display wording, the symbol column's content, the device tables, and the
    existing row scorer. There is no glyph geometry to use — ``LegendEntry`` is
    built from text lines — which is the stated limitation of this gate.
    """
    display = row_display_name(entry)
    raw = (getattr(entry, "raw_description", "") or "").strip()
    sym = (getattr(entry, "raw_symbol", "") or "").strip()
    if not display or not any(c.isalpha() for c in display):
        return REJECTED, display, "no descriptive text"
    # A row recovered by OCR is much lower-confidence evidence than one read from a
    # text layer: the characters themselves may be wrong. Measured on a raster
    # legend, the permissive gate admitted "12 fan by wired by furne c" and "height
    # per schedule of" as SYMBOLS, and they then became counted classes. For an
    # OCR-sourced row the description must therefore resolve to a device the tables
    # actually recognise — garbled text does not. The cost is real and stated: a
    # genuinely novel row on a raster legend is refused rather than guessed at.
    if text_source == "raster_ocr" and not _is_recognised_device(display):
        return (REJECTED, display,
                "OCR-recovered row does not resolve to a recognised device — "
                "refused rather than admitted as a symbol on garbled text")
    if _looks_like_metadata(display):
        return REJECTED, display, "sheet metadata (address / phone / date / url)"
    if _looks_like_prose(display):
        return REJECTED, display, "prose / general note"
    # Note / specification shapes. These are checked BEFORE the device tables
    # because ``_is_recognised_device`` is substring-based: it fires on a device
    # keyword ANYWHERE in the text, so "7.1. NONEXEMPT LIGHTING TURNS OFF." and
    # "LIGHTING CONTROL DETAIL" would otherwise be accepted as symbols on the
    # strength of the word "lighting" alone.
    if _SECTION_RE.match(display):
        return REJECTED, display, "specification / note (leading section number)"
    if _DIMENSION_LEAD_RE.match(display):
        return REJECTED, display, "row tail (leading mounting height / dimension)"
    if display.rstrip().endswith(".") and len(display.split()) >= 2:
        return REJECTED, display, "sentence / note (ends with a full stop)"
    first_disp = display.split()[0].lower().strip(".,:;") if display.split() else ""
    if first_disp in _FRAGMENT_LEAD:
        return REJECTED, display, f"continuation fragment (starts with {first_disp!r})"

    # The existing row scorer penalises note phrases; applying it to EVERY verdict
    # (not just unrecognised rows) is what keeps a detail callout out of the
    # vocabulary even when it mentions a device.
    row_score = _score_row(sym, raw or display)
    if row_score < _VOCAB_SCORE_MIN:
        return REJECTED, display, f"below vocabulary threshold (score {row_score:.1f})"

    # 1. The device tables recognise it -> a symbol, full stop.
    if _is_recognised_device(display):
        return ACCEPTED, display, "recognised device"

    # 2. Unrecognised. It must not be dropped for that alone (requirement 11: a
    #    legend symbol the global vocabulary has never seen must still work), but it
    #    does have to be row-shaped rather than a sentence fragment.
    if not _has_electrical_signal(display):
        return REJECTED, display, "no electrical signal"

    score = row_score
    # A credible SYMBOL column is the structural evidence that this is a legend row
    # rather than drawing text. A bare number or a voltage is a value, not a symbol.
    symbol_ok = bool(sym) and _is_electrical_symbol(sym) and not sym.strip(
        ".,").replace("V", "").replace("v", "").isdigit()
    if symbol_ok and score >= _VOCAB_SCORE_MIN and len(display.split()) >= 2:
        return ACCEPTED, display, f"new symbol from this legend (score {score:.1f})"
    return (AMBIGUOUS, display,
            f"electrical text with no credible symbol column (score {score:.1f})")


def _matched_alias(display: str, cls: str) -> str | None:
    """The longest alias of ``cls`` that occurs as whole tokens in ``display``.

    ``classify_text`` tells us WHICH class matched but not WHY, and the "why" is
    what decides whether the row is a bare synonym or a more specific device."""
    toks = _tokens(display)
    best = None
    for canon, aliases in CANONICAL_CLASSES:
        if canon != cls:
            continue
        for alias in aliases:
            if _phrase_matches(_tokens(alias), toks):
                if best is None or len(alias) > len(best):
                    best = alias
    return best


def canonical_for(display: str) -> str:
    """The takeoff class a legend row maps to — WITHOUT destroying its identity.

    ``classify_text`` matches whole-token aliases, so it happily collapses
    ``DISCONNECT SWITCH`` into ``switch`` and ``3 WAY SWITCH`` into ``switch``.
    That is right for a bare synonym and wrong for a more specific device: a
    disconnect switch is not a wall switch, and merging the two would silently add
    its quantity to another BOQ line.

    The test is what the row says BEYOND the alias that matched — not beyond the
    canonical's own words, which would be wrong for any synonym (``DUPLEX
    RECEPTACLE`` shares no word with ``duplex outlet``'s "outlet"). Remove the
    matched alias's tokens and the usual noise words; if nothing meaningful is
    left, the row is a synonym and adopts the class. Anything left over makes it a
    distinct symbol that keeps its own wording — requirement 6's "do not silently
    replace it unless an explicit mapping exists".
    """
    cls = classify_text(display)
    if not cls:
        return display
    alias = _matched_alias(display, cls)
    if alias is None:
        return display
    extra = (set(_tokens(display)) - set(_tokens(alias))
             - set(_tokens(cls)) - _NOISE)
    extra = {t for t in extra if not t.isdigit()} | {t for t in extra if t.isdigit()}
    return cls if not extra else display


# Words that do not make a row more specific, so they do not block adopting the
# canonical class ("DUPLEX RECEPTACLE, 3 WIRE GROUND TYPE 18\"" is still a duplex
# outlet). Mounting heights and bare numbers are stripped by normalisation.
_NOISE: frozenset[str] = frozenset({
    "a", "an", "the", "and", "or", "of", "to", "with", "w", "as", "is", "be",
    "required", "type", "mounted", "mount", "ceiling", "wall", "floor", "new",
    "existing", "typ", "typical", "noted", "otherwise", "unless", "see", "per",
})


def build(legend, run_id: str = "", templates: dict[str, Any] | None = None,
          template_paths: dict[str, str] | None = None) -> RunVocabulary:
    """Build this run's vocabulary from an already-parsed legend.

    Called ONCE per analysis, immediately after legend detection, from the data
    the parser already produced — no extra OCR, no re-parse, no second legend
    implementation (requirement 26).
    """
    entries = list(getattr(legend, "entries", []) or [])
    page_index = getattr(legend, "page_index", None)
    legend_page = (page_index + 1) if isinstance(page_index, int) else None

    symbols: list[LegendSymbol] = []
    rejected: list[dict] = []
    seen: dict[str, LegendSymbol] = {}

    ambiguous: list[dict] = []
    # Legend ORDER, not the alphabetical order detect_legend returns (requirement 12).
    ordered = sorted(entries, key=lambda e: getattr(e, "row_index", 0))
    for entry in ordered:
        sym, desc = _row_text(entry)
        verdict, display, reason = classify_row(entry)
        row = (getattr(entry, "source_line", "") or f"{sym} {desc}").strip()
        if verdict == REJECTED:
            rejected.append({"row": row, "reason": reason, "display": display})
            continue
        if verdict == AMBIGUOUS:
            ambiguous.append({"row": row, "reason": reason, "display": display})
            continue
        norm = _normalize(display)
        if not norm:
            rejected.append({"row": row, "reason": "empty after normalisation"})
            continue
        canonical = canonical_for(display)
        prior = seen.get(norm)
        if prior is not None:
            if sym and sym.lower() not in prior.aliases:
                prior.aliases.append(sym.lower())
            continue
        rec = LegendSymbol(
            id=_symbol_id(norm),
            canonical_name=canonical,
            display_name=display,
            normalized_name=norm,
            aliases=[a for a in {sym.lower()} if a],
            legend_page=legend_page,
            extraction_confidence=round(min(1.0, max(0.0, _score_row(sym, desc) / 5.0)), 3),
            source="legend",
            run_id=run_id,
            known_class=_is_recognised_device(display),
            source_row=row,
        )
        if template_paths and display in template_paths:
            rec.template_path = template_paths[display]
        if templates is not None:
            for key in (display, canonical, norm):
                if key in templates:
                    crop = templates[key]
                    if crop is not None and getattr(crop, "size", 0):
                        rec.template_quality = 1.0
                    break
        seen[norm] = rec
        symbols.append(rec)

    vocab = RunVocabulary(symbols, legend_page=legend_page, rejected_rows=rejected,
                          ambiguous_rows=ambiguous, run_id=run_id)
    logger.info(
        "Run vocabulary | %d symbol(s) from the drawing's own legend "
        "(%d known class(es), %d new to the library) | %d rejected, %d ambiguous "
        "(reported, not counted): %s",
        len(symbols), sum(1 for s in symbols if s.known_class),
        sum(1 for s in symbols if not s.known_class), len(rejected), len(ambiguous),
        [s.display_name for s in symbols])
    return vocab
