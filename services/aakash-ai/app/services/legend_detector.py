"""Stage 2 — Legend / symbol-key page detection.

Heuristic, multi-signal, text + layout based (no AI cost). For each candidate
page a confidence in ``[0, 1]`` is built from several independent signals:

  * legend / schedule **keyword** frequency (weighted — not just "LEGEND")
  * **symbol-description pairs** parsed from the page (the strongest signal)
  * **repeated short rows** (a symbol-key table is many short two-column lines)
  * **table density** from vector ruling lines / rectangles
  * a **title in large font** (font-size proxy from word-box heights)

Text comes from the **embedded PDF layer only** (plus the vector / layout
signals). Legend detection never runs OCR — doing so during Stage 2 could hang
the upload on scanned sheets — so a text-poor page is simply scored on whatever
embedded text and layout/vector signals (word boxes, ruling lines) it has.

Returns the best-scoring page — always the *best candidate*, never ``None`` when
any real page exists — plus a parsed list of legend entries
({symbol_text, description}) that seed the symbol library.
"""
from __future__ import annotations

import logging
import re
from dataclasses import dataclass, field
from functools import lru_cache

from app.services.pdf_ingestion import Document, Page

logger = logging.getLogger(__name__)

# Legend detection is text + layout based and NEVER runs OCR (see the module
# docstring and ``_resolve_text``): running OCR during Stage 2 could hang the
# upload on scanned sheets. Table-density counts are cached by page content hash
# so a page's drawings are not re-scanned; a pure function of the page.
_GRID_CACHE: dict[str, int] = {}
_CACHE_MAX = 512

# Weighted legend / schedule keywords. Do NOT rely only on "LEGEND": lighting /
# panel / device schedules and symbol keys are all legend-bearing pages. Longer,
# more specific phrases score higher and suppress the shorter phrases they
# contain (so "electrical legend" is not also counted as "legend").
KEYWORD_WEIGHTS: dict[str, float] = {
    # strong — unambiguous legend/symbol pages
    "electrical legend": 3.0,
    "symbol legend": 3.0,
    "legend": 3.0,
    "electrical symbols": 3.0,
    "drawing symbols": 3.0,
    "schedule of symbols": 3.0,
    "symbol key": 3.0,
    "symbol list": 3.0,
    "symbol schedule": 3.0,
    # medium — schedules and symbol/abbreviation blocks
    "lighting fixture schedule": 2.5,
    "fixture schedule": 2.0,
    "luminaire schedule": 2.0,
    "panel schedule": 2.0,
    "device schedule": 2.0,
    "electrical schedule": 2.0,
    "symbols": 2.0,
    "abbreviations": 2.0,
    "abbreviation": 1.5,
    "symbol": 1.5,
    # weak — supporting context
    "general notes": 1.0,
    "keynotes": 1.0,
    "schedule": 1.0,
    "key": 0.5,
    "notes": 0.5,
}

# Backwards-compatible export (some callers/tests referenced this tuple).
LEGEND_KEYWORDS = tuple(KEYWORD_WEIGHTS)

# Canonical electrical takeoff classes and the legend/label keywords that map
# to each. Order matters: more specific classes (GFCI) are tested before more
# generic ones (duplex outlet) so "GFCI receptacle" is not mislabelled.
CANONICAL_CLASSES: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("GFCI", ("gfci", "gfi", "ground fault", "ground-fault")),
    ("panel", ("panelboard", "panel", "switchboard", "load center", "loadcenter")),
    ("junction box", ("junction box", "junction", "j-box", "jbox", "j box", "pull box")),
    ("switch", ("switch", "single pole", "three-way", "3-way", "4-way", "dimmer", "toggle")),
    (
        "light fixture",
        ("light fixture", "lighting fixture", "luminaire", "fixture", "lighting",
         "recessed", "downlight", "wall pack", "lamp"),
    ),
    (
        "duplex outlet",
        # NB: the bare token "outlet" is intentionally NOT an alias — it would
        # absorb "data outlet", "telephone outlet", "floor outlet", etc. Duplex
        # is matched via "duplex", "receptacle" or an explicit qualified phrase.
        ("duplex outlet", "duplex receptacle", "duplex", "receptacle",
         "convenience outlet", "convenience receptacle", "convenience"),
    ),
)

# Default vocabulary when no legend is confidently detected — the realistic
# electrical classes an estimator expects on a small commercial plan.
DEFAULT_CLASSES: tuple[str, ...] = (
    "switch",
    "duplex outlet",
    "GFCI",
    "light fixture",
    "panel",
    "junction box",
)


_ALIAS_TOKEN_RE = re.compile(r"[a-z0-9]+")


def _tokens(text: str) -> list[str]:
    """Lower-case alphanumeric token list (hyphens/spaces are separators)."""
    return _ALIAS_TOKEN_RE.findall(text.lower())


def _phrase_matches(alias_tokens: list[str], text_tokens: list[str]) -> bool:
    """True when ``alias_tokens`` occurs as a contiguous whole-token run inside
    ``text_tokens`` — never as a substring inside a larger token."""
    n, m = len(alias_tokens), len(text_tokens)
    if n == 0 or n > m:
        return False
    for i in range(m - n + 1):
        if text_tokens[i:i + n] == alias_tokens:
            return True
    return False


def classify_text(text: str) -> str | None:
    """Map a free-text fragment (legend description or a label near a glyph) to
    a canonical class, or ``None`` if nothing matches.

    Matching is by **exact whole-token aliases**, never substring: an alias hits
    only when its token(s) appear as a contiguous run of whole tokens. This stops
    the bare word "outlet" from absorbing distinct classes such as "data outlet"
    or "telephone outlet" (which now return ``None`` and are handled as their own
    / unsupported classes upstream)."""
    toks = _tokens(text)
    if not toks:
        return None
    for cls, aliases in CANONICAL_CLASSES:
        for alias in aliases:
            if _phrase_matches(_tokens(alias), toks):
                return cls
    return None


def classify_label(token: str) -> str | None:
    """Map a short drawing label/tag (e.g. ``S3``, ``GFCI``, ``WP``, ``J``,
    ``LP-1``) sitting next to a glyph to a canonical class."""
    t = token.strip().upper().strip(".:-")
    if not t:
        return None
    if t.startswith(("GFCI", "GFI", "WP")):
        return "GFCI"
    if t.startswith(("LP", "PNL", "MDP", "DP")) or t in {"P", "PB"}:
        return "panel"
    if t in {"J", "JB", "JBOX"}:
        return "junction box"
    # switch tags: S, S1..S4, S3, SD (dimmer), $ in some fonts
    if t[0] in {"S", "$"} and (len(t) == 1 or t[1:].isdigit() or t[1] in {"D", "P"}):
        return "switch"
    return None


@dataclass
class LegendEntry:
    symbol_text: str
    description: str
    # --- additive row provenance (all defaulted, so every existing caller and
    # test is unaffected) -------------------------------------------------------
    # ``description`` above is ALREADY normalised by ``_normalize_description``,
    # which maps a row onto a canonical device name — so by the time a caller sees
    # an entry, the legend's own wording is gone. These fields keep it, which is
    # what lets the run vocabulary report "DISCONNECT SWITCH" instead of "switch".
    raw_symbol: str = ""
    raw_description: str = ""
    # The whole parsed line the row came from. Multi-column legends put several
    # rows on one line, and the parser also mis-splits a long description into
    # (symbol, description) — so the line is the context needed to tell a real row
    # from a continuation fragment.
    source_line: str = ""
    row_index: int = -1        # order the row appeared in the legend
    score: float = 0.0         # ``_score_row`` result, for auditability


@dataclass
class LegendSource:
    """One graphical symbol source discovered on the drawing set.

    Discovery only: a source names *where* extractable symbol graphics live and
    *what kind* of legend/schedule it is. It deliberately carries no extracted
    templates and no per-source entries — template extraction and matching are a
    later phase and are intentionally untouched here.
    """

    page_index: int
    page_type: str
    confidence: float          # the page's legend confidence in [0.0, 1.0]
    rotation: int              # table orientation in the raster: 0 upright, 90 rotated
    source_type: str           # electrical_legend | lighting_fixture_schedule | …
    is_primary: bool = False   # the one page returned as ``page_index`` (unchanged)
    has_graphical_symbols: bool = True


@dataclass
class LegendResult:
    page_index: int | None = None
    score: float = 0.0  # raw signal points (unbounded) — kept for debugging
    confidence: float = 0.0  # normalised legend confidence in [0.0, 1.0]
    entries: list[LegendEntry] = field(default_factory=list)
    # Multi-source discovery (additive; backward compatible). The PRIMARY source
    # is always ``sources[0]`` and mirrors ``page_index`` exactly, so any caller
    # that still reads ``page_index``/``entries`` behaves as before. Supplementary
    # graphical symbol sources (e.g. a lighting fixture schedule on another sheet)
    # follow. Empty only when no candidate page exists.
    sources: list[LegendSource] = field(default_factory=list)

    def canonical_vocabulary(self) -> list[str]:
        """The valid symbol classes for this drawing.

        Consultant-independence (stabilization CHANGE 1): the effective
        vocabulary is ``DEFAULT_CLASSES ∪ legend_classes``. The legend may only
        ADD classes it defines; it can never REMOVE the standard baseline. A
        partially-parsed legend therefore can no longer *narrow* the vocabulary
        (which previously made a thin legend worse than none). The default set
        is always present as a floor. API unchanged: still returns ``list[str]``.
        """
        found: list[str] = list(DEFAULT_CLASSES)
        for entry in self.entries:
            cls = classify_text(f"{entry.symbol_text} {entry.description}")
            if cls and cls not in found:
                found.append(cls)
        return found


# --- Legend row parsing --------------------------------------------------- #
# A legend row is a symbol (glyph or short tag) followed by a short description.
# Several rows may share one physical line (multi-column legends): the
# description ends at a 2+ space column gap or end-of-line, so a wide
# symbol→description gap stays in one row while genuine columns split. Handles:
#   "○ Duplex Outlet"   "□ Junction Box"   "S Single Pole Switch"
#   "S3 Three Way Switch"   "WP Weatherproof Receptacle"
#   "GFCI Duplex Receptacle"   "EXIT Exit Sign"   "S3  THREE-WAY SWITCH"
#   "○ Duplex Outlet    □ Junction Box"   (multi-column)
# The symbol MUST begin at a real token boundary — start of line or a column
# gap — never mid-word: the ``(?<![A-Za-z0-9])`` guard stops the ≤6-char symbol
# alternative from latching onto the tail of a long all-caps word (which
# truncated "LIGHTING"→"GHTING", "TELEPHONE"→"EPHONE"). When the leading token
# is a long word there is simply no symbol, and the whole line is kept as the
# description (text-only row) with its full text intact.
_ROW_RE = re.compile(
    r"(?<![A-Za-z0-9])"                              # symbol not mid-word
    r"(?P<sym>[^\w\s]{1,3}|[A-Z0-9$#&/°Ø.\-]{1,6})"  # glyph OR short upper tag
    r"[\s\-:.\)]+"
    # description may start with a letter OR a number (voltages/spec values are
    # common) and may contain #, %, " and . (wire/conduit sizes, ratings).
    r"(?P<desc>[A-Za-z0-9][A-Za-z0-9 /,'&()\-#%\".]{2,40}?)"
    r"(?=\s{2,}|$)"
)

# Titles / column headers / drawing metadata that are NOT legend entries.
_HEADER_TERMS = (
    "legend", "schedule", "abbreviation", "general note", "keynote",
    "sheet note", "notes", "symbol", "description", "mark", "manufacturer",
    "catalog", "remark", "quantity", "mounting", "scale", "north",
    "revision", "project", "sheet no", "drawn by", "checked by", "title",
)

# Normalised names for common devices NOT covered by the canonical takeoff
# classes (``classify_text``). Specific phrases first. Requirement 6's examples
# ("Duplex Receptacle"→"duplex outlet", "Lighting Fixture"→"light fixture",
# "J-Box"→"junction box") are handled by ``classify_text``; these cover the rest.
_DEVICE_NORM: tuple[tuple[str, str], ...] = (
    ("smoke detector", "smoke detector"),
    ("carbon monoxide", "carbon monoxide detector"),
    ("exit sign", "exit sign"),
    ("emergency light", "emergency light"),
    ("night light", "emergency light"),
    ("combination starter", "motor starter"),
    ("motor starter", "motor starter"),
    ("disconnect", "disconnect switch"),
    ("safety switch", "disconnect switch"),
    ("contactor", "contactor"),
    ("time clock", "time clock"),
    ("timeclock", "time clock"),
    ("photocell", "photocell"),
    ("occupancy sensor", "occupancy sensor"),
    ("vacancy sensor", "vacancy sensor"),
    ("thermostat", "thermostat"),
    ("transformer", "transformer"),
    ("telephone", "telephone outlet"),
    ("television", "television outlet"),
    ("data outlet", "data outlet"),
    ("fire alarm", "fire alarm device"),
    ("pull station", "fire alarm pull station"),
    ("strobe", "fire alarm horn strobe"),
    ("speaker", "speaker"),
    ("ceiling fan", "ceiling fan"),
    ("clock", "clock"),
)


def _resolve_text(page: Page) -> tuple[str, list, bool]:
    """Return ``(text, words, used_ocr)`` for a page — never runs OCR.

    Uses only what ingestion already produced: the embedded PDF text and word
    boxes. Legend detection must not run OCR (doing so in Stage 2 could hang the
    upload on scanned sheets), so a text-poor page keeps its (possibly empty)
    embedded text and is scored on the available layout / vector signals
    (``page.words``, ``page.drawings``). ``used_ocr`` is always ``False`` and is
    kept only so the return shape / debug log stay unchanged.
    """
    return page.text or "", list(page.words or []), False


@lru_cache(maxsize=1024)
def _matched_keywords_cached(text_low: str) -> tuple[str, ...]:
    matched: list[str] = []
    for kw in sorted(KEYWORD_WEIGHTS, key=len, reverse=True):
        if kw in text_low and not any(kw in longer for longer in matched):
            matched.append(kw)
    return tuple(matched)


def _matched_keywords(text_low: str) -> list[str]:
    """Keywords present in the text, with shorter phrases suppressed when a
    longer matched phrase already contains them. Cached by text."""
    return list(_matched_keywords_cached(text_low))


def _normalize_description(desc: str) -> str:
    """Normalise a legend description to a canonical device name (requirement 6).

    "Duplex Receptacle" → "duplex outlet", "Lighting Fixture" → "light fixture",
    "J-Box" → "junction box" (via ``classify_text``); other common devices via
    ``_DEVICE_NORM``. Unknown descriptions are returned cleaned/lower-cased.
    """
    low = " ".join(desc.split()).lower().strip(" .:-")
    for term, norm in _DEVICE_NORM:
        if term in low:
            return norm
    cls = classify_text(low)
    if cls:
        return cls
    return low


def _is_recognised_device(text: str) -> bool:
    low = " ".join(text.split()).lower().strip(" .:-")
    if not low:
        return False
    return classify_text(low) is not None or any(t in low for t, _ in _DEVICE_NORM)


# --- Legend row scoring (smart accept, not hard reject) ------------------- #
# The symbol+text row shape also matches annotation prose, addresses, dimensions
# and callouts, so each candidate row is *scored* rather than gated by a rigid
# whitelist: positive signals (a real electrical symbol, an electrical
# description, two-column shape) push the score up, negative signals (address /
# phone / URL / prose) push it down, and rows scoring at or above the threshold
# are kept. This keeps legitimate rows — including short symbols (S, 3S, JB, …),
# numbers, voltages, dashes and conduit/wire sizes — that a hard whitelist wrongly
# dropped, while still discarding genuine garbage.
_ASCII_PUNCT: frozenset[str] = frozenset(r"""!"#$%&'()*+,-./:;<=>?@[\]^_`{|}~""")

# Common electrical symbol abbreviations. Presence in the symbol column is a
# strong positive signal; these are NEVER rejected for being short.
_SYMBOL_ABBREV_WHITELIST: frozenset[str] = frozenset({
    "S", "3S", "4S", "SS", "SW", "JB", "JBOX", "GFCI", "GFI", "WP", "IG",
    "TEL", "TV", "DATA", "FA", "FACP", "SD", "MD", "CD", "EM", "EX", "EXIT",
    "L", "LT", "LF", "LP", "P", "PB", "PNL", "PANEL", "XFMR", "XFER", "T",
    "DISC", "DS", "MOTOR", "MTR", "M", "EF", "CF", "OCC", "OS", "VS", "TS",
    "PC", "TC", "HD", "AV", "J", "D", "R", "C", "H", "F", "K", "CR", "MC",
})

# Electrical / equipment vocabulary. Any of these in the description is a
# positive signal even when the description does not resolve to a canonical
# takeoff class (so partial OCR of a real device is still kept).
_ELECTRICAL_WORDS: frozenset[str] = frozenset({
    "outlet", "receptacle", "duplex", "quad", "switch", "dimmer", "panel",
    "panelboard", "switchboard", "breaker", "fuse", "disconnect", "light",
    "lighting", "fixture", "luminaire", "lamp", "led", "fluorescent",
    "incandescent", "recessed", "downlight", "sconce", "wallpack", "ballast",
    "motor", "starter", "contactor", "relay", "transformer", "junction",
    "conduit", "wire", "wiring", "cable", "circuit", "feeder", "branch",
    "ground", "grounding", "neutral", "phase", "conductor", "raceway",
    "sensor", "detector", "smoke", "alarm", "strobe", "horn", "pull",
    "station", "exit", "sign", "emergency", "occupancy", "vacancy",
    "photocell", "thermostat", "clock", "speaker", "camera", "telephone",
    "phone", "television", "jack", "outlet", "data", "network", "fan",
    "heater", "meter", "service", "gfci", "weatherproof", "mounted",
    "ceiling", "wall", "floor", "device", "equipment", "fixture", "connection",
})

# Annotation / note phrases that describe instructions, not devices.
_NOTE_PHRASES: tuple[str, ...] = (
    "field verify", "verify in field", "see note", "see detail", "typical",
    "refer to", "as required", "provide", "coordinate", "not used",
    "for reference", "unless noted", "u.n.o", "existing to remain",
)

# Metadata patterns (address / zip / phone / URL / email / date / coordinate).
# These are negatives; note that voltage, amperage, "#", "%", conduit and wire
# sizes are deliberately NOT here — they are common inside legend descriptions.
_URL_RE = re.compile(r"https?://|www\.", re.IGNORECASE)
_EMAIL_RE = re.compile(r"[^\s@]+@[^\s@]+\.[a-z]{2,}", re.IGNORECASE)
_ZIP_RE = re.compile(r"^\d{5}(?:-\d{4})?$")
_PHONE_RE = re.compile(r"\(?\d{3}\)?[.\-\s]\d{3}[.\-\s]\d{4}")
_DATE_RE = re.compile(r"\b\d{1,4}[/\-.]\d{1,2}[/\-.]\d{2,4}\b")
_COORD_RE = re.compile(r"[-+]?\d+\.\d+[,\s]+[-+]?\d+\.\d+")
_ADDRESS_RE = re.compile(
    r"^\d{1,6}\s+\w+.*\b(street|st|avenue|ave|road|rd|blvd|boulevard|drive|dr|"
    r"lane|ln|court|ct|suite|ste|floor|fl|highway|hwy|way)\b",
    re.IGNORECASE,
)

# Score threshold: a row is kept when its score reaches this. Acceptance
# effectively requires an electrical description (device or keyword); a valid
# symbol alone is supporting, not sufficient.
_SCORE_THRESHOLD = 3.0


def _is_cad_glyph(sym: str) -> bool:
    """True for a geometric CAD glyph — 1–3 characters that are all
    non-alphanumeric, non-ASCII-punctuation and non-space (○ ● □ ■ △ ▲ ◇ ◆ ⊗ ⊙)."""
    s = sym.strip()
    if not s or len(s) > 3:
        return False
    return all(
        (not c.isalnum()) and (c not in _ASCII_PUNCT) and (not c.isspace())
        for c in s
    )


def _is_electrical_symbol(sym: str) -> bool:
    """A symbol column that looks like a real electrical symbol: a CAD glyph, a
    single letter, a whitelisted abbreviation, or a known device tag (S3, WP,
    LP-1 …). Short symbols are valid — they are never penalised for length."""
    s = sym.strip()
    if not s:
        return False
    if _is_cad_glyph(s):
        return True
    if len(s) == 1 and s.isalpha():
        return True
    up = s.upper()
    return up in _SYMBOL_ABBREV_WHITELIST or classify_label(up) is not None


def _has_electrical_signal(desc: str) -> bool:
    """True when the description carries electrical meaning — an electrical
    keyword, or a voltage / amperage / wire-size / conduit-size token (all of
    which are common and legitimate in legend descriptions)."""
    low = desc.lower()
    if any(w in low for w in _ELECTRICAL_WORDS):
        return True
    # voltage / amperage / kVA / horsepower / wire gauge / conduit size
    return bool(
        re.search(r"\b\d{1,4}\s*(?:v|kv|a|ka|kw|kva|hp|w)\b", low)
        or re.search(r"#\s*\d{1,2}\b", low)          # #12 wire
        or re.search(r"\b\d{1,2}\s*awg\b", low)       # 12 AWG
        or re.search(r"\bkcmil\b|\bmcm\b", low)
        or re.search(r"\d\s*[/-]\s*\d\s*\"", low)     # 3/4" conduit
    )


def _looks_like_metadata(text: str) -> bool:
    """True for address / zip / phone / URL / email / date / coordinate content
    — sheet metadata that is never a legend device."""
    s = text.strip()
    return bool(
        _URL_RE.search(s)
        or _EMAIL_RE.search(s)
        or _PHONE_RE.search(s)
        or _COORD_RE.search(s)
        or _ADDRESS_RE.search(s)
        or _ZIP_RE.match(s)
        or _DATE_RE.search(s)
    )


def _looks_like_prose(line: str) -> bool:
    """True for a specification paragraph / general-note sentence: a single
    (non-column) run of more than eight words. Multi-column legend lines split
    on 2+ spaces into short segments and are not flagged."""
    for segment in re.split(r"\s{2,}", line.strip()):
        if len(segment.split()) > 8:
            return True
    return False


def _score_row(sym: str, desc: str) -> float:
    """Score a candidate legend row (requirement: smart scoring, not hard
    rejection). Positive: electrical symbol, electrical/recognised description,
    two-column shape, reasonable length. Negative: metadata, note phrases."""
    s, d = sym.strip(), desc.strip()
    low = d.lower()
    score = 0.0

    # --- positive signals ---
    if _is_electrical_symbol(s):
        score += 1.0                                   # real symbol on the left
    if d and any(c.isalpha() for c in d):
        if _is_recognised_device(d):
            score += 3.0                               # resolves to a device
        elif _has_electrical_signal(d):
            score += 2.0                               # electrical keyword/spec
    if s and d:
        score += 0.5                                   # two-column legend shape
    if 2 <= len(d) <= 60 and len(d.split()) <= 8:
        score += 0.5                                   # reasonable length

    # --- negative signals ---
    if _looks_like_metadata(d):
        score -= 6.0                                   # address/phone/url/etc.
    if any(p in low for p in _NOTE_PHRASES):
        score -= 4.0                                   # annotation, not a device

    return score


def _is_header_or_note(line: str) -> bool:
    """Titles, column headers and drawing metadata are not legend entries."""
    low = line.lower()
    return any(term in low for term in _HEADER_TERMS)


def _accept_row(sym: str, desc: str) -> bool:
    """Structural extraction gate: keep a parsed pair as a *candidate* row when
    it has a plausible symbol OR an electrical description, so scoring
    (``_score_row``) makes the final accept/reject decision. Kept deliberately
    permissive — short symbols (S, 3S, JB …) and voltage/spec descriptions all
    pass through to scoring rather than being dropped here."""
    if not any(c.isalpha() for c in desc) or len(desc.split()) > 8:
        return False
    if _is_electrical_symbol(sym):        # glyph, single letter, abbrev or tag
        return True
    if _has_electrical_signal(desc):      # electrical keyword / voltage / spec
        return True
    return _is_recognised_device(desc)


def _looks_like_symbol(tok: str) -> bool:
    """True when ``tok`` is plausibly a legend *symbol* rather than an ordinary
    description word. A symbol is a glyph, a single letter, a known abbreviation
    / device tag, or a short alphanumeric tag (≤4 chars with a digit, or ≤2
    chars). English words (SMOKE, MOTION, DUPLEX, LIGHTING …) are NOT symbols —
    peeling them off would drop or split the description, so those lines are
    kept whole as text-only descriptions instead."""
    t = tok.strip()
    if not t:
        return False
    if not t[0].isalnum():            # glyph / punctuation-led symbol (○ □ △ …)
        return True
    if _is_electrical_symbol(t):      # single letter, abbreviation or device tag
        return True
    if len(t) <= 2:                   # short tag (e.g. AV, IG)
        return True
    # An alphanumeric tag with a digit (A1, L6-30, 2H) — description words never
    # contain digits, so this cannot swallow an ordinary word.
    return len(t) <= 8 and any(c.isdigit() for c in t)


def _parse_line(line: str) -> list[tuple[str, str]]:
    """Parse one physical line into zero or more (symbol, description) pairs —
    supports glyphs, short tags, multi-column rows and text-only device rows.

    Only a token that ``_looks_like_symbol`` is peeled off as the symbol column;
    otherwise the full line is kept as a text-only description. This prevents a
    long or ordinary word from being mistaken for a symbol (which previously
    truncated it — "LIGHTING FIXTURE" → symbol "GHTING")."""
    rows: list[tuple[str, str]] = []
    for m in _ROW_RE.finditer(line):
        sym, desc = m.group("sym").strip(), m.group("desc").strip()
        if not _looks_like_symbol(sym):  # a word mis-read as a symbol column
            continue
        if _accept_row(sym, desc):
            rows.append((sym, desc))
    if rows:
        return rows
    # Text-only row: no symbol column, but the whole line names a device.
    if _is_recognised_device(line) and len(line.split()) <= 6:
        return [("", " ".join(line.split()))]
    return []


@lru_cache(maxsize=1024)
def _parse_legend(text: str) -> tuple[tuple[LegendEntry, ...], dict[str, int]]:
    """Parse, score, de-duplicate and sort legend entries from page text.

    Returns ``(entries, stats)`` where ``stats`` holds the counters
    ``rows_scanned``, ``rows_accepted``, ``rows_rejected``, ``duplicates_removed``
    and ``final_entries``.

    Each candidate row is *scored* (``_score_row``) rather than gated by a rigid
    whitelist: rows scoring at/above ``_SCORE_THRESHOLD`` are kept. This keeps
    legitimate rows — short symbols (S, 3S, JB …), numbers, voltages, dashes,
    conduit/wire sizes — that hard rejection wrongly dropped, while still
    discarding metadata, prose and note callouts. Descriptions are whitespace/
    unicode-normalised (the original wording is preserved, nothing is invented);
    only EXACT duplicates — same symbol AND same normalised description — are
    removed. Titles / column headers / blank / prose lines are ignored; wrapped
    descriptions (a short lower-case continuation) are joined onto the row above.
    """
    # Join wrapped-description continuations before parsing.
    merged: list[str] = []
    for raw in text.splitlines():
        ln = raw.strip()
        if not ln:
            continue
        if (
            merged
            and ln[0].islower()
            and len(ln.split()) <= 4
            and not _ROW_RE.match(ln)
            and not _is_header_or_note(ln)
            and not _parse_line(merged[-1])  # only extend a row that didn't parse
        ):
            merged[-1] = f"{merged[-1]} {ln}"
        else:
            merged.append(ln)

    scanned = accepted = rejected = 0
    entries: list[LegendEntry] = []
    seen: set[tuple[str, str]] = set()  # exact-duplicate key: (symbol, norm_desc)
    for line in merged:
        scanned += 1
        # Column headers / titles / notes and specification prose are not rows.
        if _is_header_or_note(line) or _looks_like_prose(line):
            logger.debug("legend row %03d SKIP(header/prose) | %r", scanned, line)
            rejected += 1
            continue
        parsed = _parse_line(line)
        if not parsed:
            logger.debug("legend row %03d SKIP(no-parse)     | %r", scanned, line)
            rejected += 1
            continue
        for sym, desc in parsed:
            norm = _normalize_description(desc)
            score = _score_row(sym, desc)
            # Row-extraction audit trace: raw line -> extracted (sym|desc) ->
            # normalised -> accept/reject. This is where truncation would show.
            logger.debug(
                "legend row %03d %s | line=%r sym=%r desc=%r norm=%r score=%.1f",
                scanned,
                "ACCEPT" if score >= _SCORE_THRESHOLD else "REJECT",
                line,
                sym,
                desc,
                norm,
                score,
            )
            if score < _SCORE_THRESHOLD:
                rejected += 1
                continue
            accepted += 1
            key = (sym, norm)
            if key in seen:  # remove only EXACT duplicates
                continue
            seen.add(key)
            entries.append(LegendEntry(
                symbol_text=sym, description=norm,
                raw_symbol=sym, raw_description=desc, source_line=line,
                row_index=len(entries), score=score))
            if len(entries) >= 200:
                break
        if len(entries) >= 200:
            break

    # Sort output alphabetically (by description, then symbol) for stable output.
    # ``row_index`` above already captured the legend's own order, so the run
    # vocabulary can restore it without changing this long-standing behaviour.
    entries.sort(key=lambda e: (e.description, e.symbol_text))
    stats = {
        "rows_scanned": scanned,
        "rows_accepted": accepted,
        "rows_rejected": rejected,
        "duplicates_removed": accepted - len(entries),
        "final_entries": len(entries),
    }
    return tuple(entries), stats


def _parse_entries(text: str) -> list[LegendEntry]:
    """Parse & normalise legend rows from page text — robust to glyphs, short
    tags, text-only rows, multi-column layouts and wrapped descriptions.

    De-duplicated and cached; returns a fresh list so callers may mutate it."""
    return list(_parse_legend(text)[0])


def _grid_density(page: Page) -> int:
    """Count vector ruling lines / rectangles — a proxy for table structure.

    Cached by page content hash (a page's drawing set is fixed)."""
    sha = page.sha or ""
    if sha and sha in _GRID_CACHE:
        return _GRID_CACHE[sha]
    grid = 0
    for d in page.drawings or []:
        try:
            for it in d.get("items", []):
                op = it[0]
                if op == "re":
                    grid += 1
                elif op == "l":
                    (x0, y0), (x1, y1) = it[1], it[2]
                    if abs(x0 - x1) < 1.0 or abs(y0 - y1) < 1.0:  # h/v ruling
                        grid += 1
        except Exception:
            continue
    if sha:
        if len(_GRID_CACHE) >= _CACHE_MAX:
            _GRID_CACHE.clear()
        _GRID_CACHE[sha] = grid
    return grid


def _score_page(
    text: str, words: list, page: Page, entries: list[LegendEntry]
) -> tuple[float, float, list[str]]:
    """Return ``(confidence[0..1], raw_score, matched_keywords)``.

    When a page has no text (e.g. a scanned sheet — OCR is never run here) the
    keyword / pair / short-row signals are simply zero and scoring continues on
    the available layout / vector signals (table density, word-box heights).
    """
    text_low = text.lower()
    matched = _matched_keywords(text_low)

    # --- keyword signal (frequency-aware) ---
    kw_points = 0.0
    for kw in matched:
        kw_points += KEYWORD_WEIGHTS[kw]
        extra = text_low.count(kw) - 1
        if extra > 0:
            kw_points += min(extra, 3) * 0.3
    kw_norm = min(1.0, kw_points / 6.0)

    # --- symbol/description pair signal (strongest legend indicator) ---
    pair_norm = min(1.0, len(entries) / 6.0)

    # --- repeated short rows (two-column key table) ---
    lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
    short = sum(1 for ln in lines if 1 <= len(ln) <= 45)
    struct_norm = min(1.0, short / 15.0)

    # --- table density from vector ruling lines / rectangles ---
    grid = _grid_density(page)
    table_norm = min(1.0, grid / 25.0)

    # --- title in large font (font-size proxy from word-box heights) ---
    strong = [k for k in matched if KEYWORD_WEIGHTS[k] >= 3.0]
    title_norm = 0.0
    if strong:
        title_norm = 0.5
        for ln in lines:
            low = ln.lower()
            if len(ln) <= 30 and any(s in low for s in strong):
                title_norm = 1.0
                break
        heights = [w[3] - w[1] for w in (words or []) if (w[3] - w[1]) > 0]
        if heights:
            med = sorted(heights)[len(heights) // 2]
            if med and max(heights) >= 1.8 * med:
                title_norm = max(title_norm, 0.8)

    confidence = (
        0.38 * kw_norm
        + 0.32 * pair_norm
        + 0.14 * struct_norm
        + 0.08 * table_norm
        + 0.08 * title_norm
    )
    confidence = max(0.0, min(1.0, confidence))
    raw = kw_points + len(entries) + 0.1 * short + 0.05 * grid
    return confidence, raw, matched


# --- Multi-source legend discovery --------------------------------------- #
# A drawing set often defines its symbols across several graphical sources — an
# electrical symbol legend PLUS a lighting fixture schedule, and sometimes a
# separate fire-alarm or control legend. Discovery classifies each such source
# so a later phase can extract from all of them; text-only schedules (panel
# schedules, specification fixture tables, equipment lists) carry no graphical
# symbol column and are intentionally excluded.
#
# Order matters: the most specific title wins so "ELECTRICAL SYMBOL LEGEND" is an
# electrical_legend, not a generic symbol legend. Bare tokens like "FIRE ALARM"
# are deliberately NOT used — they appear inside ordinary legend descriptions —
# only the explicit "… LEGEND"/"… SCHEDULE" phrases qualify.
_SOURCE_TYPE_PATTERNS: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("electrical_legend",
     ("electrical symbol", "electrical legend", "symbol legend",
      "schedule of symbols", "symbol schedule", "symbol key", "symbol list")),
    ("luminaire_schedule", ("luminaire schedule", "luminaire legend")),
    ("lighting_fixture_schedule",
     ("lighting fixture schedule", "fixture schedule")),
    ("lighting_legend", ("lighting legend", "lighting symbol")),
    ("fire_alarm_legend", ("fire alarm legend", "fire alarm symbol")),
    ("power_legend", ("power legend", "power symbol")),
    ("control_legend", ("control legend", "control symbol")),
)


def _has_symbol_column(page: Page) -> bool:
    """True when the page exposes an explicit ``SYMBOL`` column header — the
    reliable marker of a table that carries a *graphical* symbol per row (as
    opposed to a text-only schedule of marks/types). Uses embedded word boxes
    only; no rendering, no OCR."""
    for w in page.words or []:
        try:
            if str(w[4]).upper().strip(" :.") == "SYMBOL":
                return True
        except Exception:
            continue
    return False


def _classify_source_type(page: Page, text: str) -> str | None:
    """Classify a page as a known graphical symbol source, or ``None``.

    A page qualifies only if it advertises a symbol source in its text (a
    legend/schedule title) or is already typed ``LEGEND``. The most specific
    title pattern wins."""
    low = (text or "").lower()
    for source_type, patterns in _SOURCE_TYPE_PATTERNS:
        if any(p in low for p in patterns):
            return source_type
    if (page.page_type or "").upper() == "LEGEND":
        return "electrical_legend"
    return None


def _source_rotation(page: Page) -> int:
    """Table orientation of a source *in the rendered raster*: ``0`` when the
    symbol table reads upright, ``90`` when it is drawn rotated (its rows run
    sideways and would need de-rotation before extraction).

    Reuses the template layer's rotation-corrected word boxes read-only so the
    two stages agree on orientation; falls back to ``0`` when the imaging stack
    (OpenCV) is unavailable, so discovery never hard-depends on it."""
    try:
        from app.services import template_matcher as _tm
        if getattr(_tm, "cv2", None) is None:
            return 0
        gray = _tm._to_gray(page.image)
        wpx = _tm._words_px(page, gray)
    except Exception:
        return 0
    vert = horiz = 0
    for (x0, y0, x1, y1, t) in wpx:
        if len(str(t).strip()) < 3:
            continue
        w, h = x1 - x0, y1 - y0
        if h > w * 1.3:
            vert += 1
        elif w > h * 1.3:
            horiz += 1
    return 90 if vert > horiz else 0


def _build_source(page: Page, text: str, confidence: float,
                  is_primary: bool) -> LegendSource | None:
    """Assemble a :class:`LegendSource` for a page, or ``None`` when the page is
    not a graphical symbol source (no ``SYMBOL`` column / unrecognised type).

    The primary legend is always emitted (it is, by selection, a symbol
    legend); supplementary pages must carry a real graphical symbol column."""
    source_type = _classify_source_type(page, text)
    if source_type is None:
        return None
    has_graphics = _has_symbol_column(page)
    if not is_primary and not has_graphics:
        return None
    return LegendSource(
        page_index=page.index,
        page_type=page.page_type or "OTHER",
        confidence=round(confidence, 3),
        rotation=_source_rotation(page),
        source_type=source_type,
        is_primary=is_primary,
        has_graphical_symbols=has_graphics,
    )


def detect_legend(document: Document) -> LegendResult:
    """Select the best legend page and parse its entries.

    Scores every real (non-blank, non-duplicate) page with several signals and
    returns the highest-scoring page. Per requirement, the *best candidate* is
    always returned when any real page exists — detection never fails silently
    by returning ``None`` — with a confidence conveying how legend-like it is.
    """
    best: LegendResult | None = None
    best_key = (-1.0, -1.0)
    best_text = ""
    best_page: Page | None = None
    scored: list[tuple[Page, str, float]] = []  # (page, text, confidence)

    for page in document.pages:
        if page.blank or page.duplicate_of is not None:
            continue
        text, words, used_ocr = _resolve_text(page)
        entries = _parse_entries(text)
        confidence, raw, matched = _score_page(text, words, page, entries)
        scored.append((page, text, confidence))

        logger.debug(
            "legend score page=%d conf=%.3f raw=%.2f ocr=%s keywords=%s "
            "short_rows=%d entries=%d rows=%s",
            page.number,
            confidence,
            raw,
            used_ocr,
            matched,
            sum(1 for ln in text.splitlines() if 1 <= len(ln.strip()) <= 45),
            len(entries),
            [f"{e.symbol_text}|{e.description}" for e in entries[:5]],
        )

        key = (round(confidence, 6), raw)
        if key > best_key:
            best_key = key
            best_text = text
            best_page = page
            best = LegendResult(
                page_index=page.index,
                score=round(raw, 3),
                confidence=round(confidence, 3),
                entries=entries,
            )


    if best is None:
        logger.info("legend: no candidate pages (all blank/duplicate)")
        return LegendResult()

    # --- Multi-source discovery (additive; selection above is unchanged) ---- #
    # PRIMARY = the page selected above (mirrors page_index exactly). SUPPLEMENTARY
    # = every OTHER page that is a graphical symbol source (has a SYMBOL column and
    # a recognised legend/schedule type), highest-confidence first. Text-only
    # schedules, panel schedules and specification/equipment tables lack a SYMBOL
    # column and are therefore skipped. This only *discovers* sources — nothing
    # downstream consumes them yet.
    sources: list[LegendSource] = []
    primary = _build_source(best_page, best_text, best.confidence, is_primary=True)
    if primary is None:
        # The selected page is always the primary source, even if its title does
        # not match a known pattern — keep the invariant that sources[0] mirrors
        # page_index so callers can rely on it.
        primary = LegendSource(
            page_index=best_page.index,
            page_type=best_page.page_type or "OTHER",
            confidence=best.confidence,
            rotation=_source_rotation(best_page),
            source_type=(best_page.page_type or "legend").lower(),
            is_primary=True,
            has_graphical_symbols=_has_symbol_column(best_page),
        )
    sources.append(primary)
    for page, text, confidence in sorted(scored, key=lambda s: s[2], reverse=True):
        if page.index == best.page_index:
            continue
        supp = _build_source(page, text, confidence, is_primary=False)
        if supp is not None:
            sources.append(supp)
    best.sources = sources
    logger.info(
        "legend sources discovered: %d | %s",
        len(sources),
        [(s.page_index + 1, s.source_type, f"conf={s.confidence}",
          f"rot={s.rotation}", "PRIMARY" if s.is_primary else "supplementary")
         for s in sources],
    )

    # Entry-parsing diagnostics for the selected legend page.
    _, stats = _parse_legend(best_text)
    logger.info(
        "legend selected page=%d (index=%d) confidence=%.3f | "
        "rows_scanned=%d rows_accepted=%d rows_rejected=%d "
        "duplicates_removed=%d final_entries=%d",
        best.page_index + 1,
        best.page_index,
        best.confidence,
        stats["rows_scanned"],
        stats["rows_accepted"],
        stats["rows_rejected"],
        stats["duplicates_removed"],
        stats["final_entries"],
    )
    logger.info(
        "legend entries: %s",
        [(e.symbol_text, e.description) for e in best.entries],
    )
    return best
