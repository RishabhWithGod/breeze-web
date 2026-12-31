"""Dynamic symbol vocabulary — Alias Resolver + Symbol lifecycle (Phase 1).

The fixed-vocabulary path (legend_detector.classify_text / _DEVICE_NORM) stays
the source of KNOWN canonical names; this module adds the *dynamic* layer on top:
any legend description the known vocabulary does not cover is resolved to a NEW
**candidate** symbol rather than being discarded. Trivial textual variants (case,
punctuation, whitespace, a trailing plural) collapse onto one canonical via a
normalised alias key, so e.g. ``EXIT`` / ``Exit`` / ``Exit.`` group together;
deeper semantic merges (``Exit Light`` == ``Exit Sign``) are intentionally left to
human review / merge in a later phase and are NOT guessed here.

Nothing in this module hard-codes a symbol name: known names come from the
existing normaliser, unknown names are minted from the drawing's own text. The
Alias Resolver is deliberately introduced BEFORE canonicalisation so the alias →
canonical mapping is the single place future promotion/merge logic will hook in.

This module is pure/in-memory (no persistence — that is Phase 5) and is only ever
exercised when ``Settings.self_learning`` is on, so the OFF path is untouched.
"""
from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass, field

from app.services.legend_detector import (
    _DEVICE_NORM,
    _normalize_description,
    classify_text,
)

# Symbol lifecycle. Promotion is never automatic after a single project
# (promotion rules arrive in a later phase); a freshly discovered symbol is
# always a CANDIDATE, and the seed vocabulary is treated as PRODUCTION.
STATUS_CANDIDATE = "candidate"
STATUS_VERIFIED = "verified"
STATUS_PRODUCTION = "production"
STATUS_DEPRECATED = "deprecated"
STATUS_REJECTED = "rejected"     # human-rejected candidate (never counted/priced)

_SLUG_RE = re.compile(r"[^a-z0-9]+")


def _slug(text: str) -> str:
    """Normalised alias key: lower-case, non-alphanumerics → single spaces,
    trailing plural folded, trimmed. Groups trivial textual variants only."""
    s = _SLUG_RE.sub(" ", text.lower()).strip()
    # fold a simple trailing plural ("outlets" -> "outlet") so case/plural
    # variants collapse; deliberately conservative (no stemming beyond this).
    if len(s) > 3 and s.endswith("s") and not s.endswith("ss"):
        s = s[:-1]
    return s


def _symbol_id(canonical: str) -> str:
    """Deterministic, content-addressed id so the SAME symbol gets the SAME id
    across runs and projects (a prerequisite for the future shared library)."""
    return "sym_" + hashlib.sha1(canonical.encode("utf-8")).hexdigest()[:8]


@dataclass
class Symbol:
    """A vocabulary entry with lifecycle metadata (schema is fixed by spec)."""
    id: str
    canonical: str
    aliases: list[str] = field(default_factory=list)
    status: str = STATUS_CANDIDATE
    source: str = "legend"
    created_from: str = ""
    confidence: float = 0.0

    def to_dict(self) -> dict:
        return {
            "id": self.id,
            "canonical": self.canonical,
            "aliases": list(self.aliases),
            "status": self.status,
            "source": self.source,
            "created_from": self.created_from,
            "confidence": round(float(self.confidence), 3),
        }


class AliasResolver:
    """Resolve raw legend descriptions to canonical :class:`Symbol` records.

    Known descriptions map to the existing production vocabulary; unknown ones
    mint a new candidate symbol keyed by a normalised alias slug so trivial
    variants share one canonical. The resolver accumulates every alias it sees
    per canonical, which is exactly the state a later merge/promote step needs.
    """

    def __init__(self, seed: dict[str, str] | None = None) -> None:
        self._by_canonical: dict[str, Symbol] = {}
        # Seed the alias→canonical map from the persistent library so a variant
        # seen in an earlier project resolves to the SAME canonical here (the
        # library is how each project teaches the next). Seeding only affects
        # grouping of unknowns; known-vocabulary mapping is unchanged.
        self._alias_key_to_canonical: dict[str, str] = dict(seed or {})

    @staticmethod
    def _known_canonical(text: str) -> str | None:
        """Canonical name IFF the KNOWN vocabulary maps it (not passthrough).

        Reuses the existing normaliser so a self-learning run classifies the seed
        classes exactly as the fixed pipeline does — only genuinely unknown rows
        diverge into the candidate path."""
        low = " ".join(text.split()).lower().strip(" .:-")
        if not low:
            return None
        if classify_text(low) is not None:
            return _normalize_description(text)
        for term, norm in _DEVICE_NORM:
            if term in low:
                return norm
        return None

    def resolve(self, text: str, created_from: str = "") -> Symbol | None:
        """Return the (existing or newly minted) canonical symbol for ``text``.

        Returns ``None`` only for empty text. Known → production symbol; unknown
        → candidate symbol grouped by normalised alias key."""
        low = " ".join(text.split()).lower().strip(" .:-")
        if not low:
            return None
        known = self._known_canonical(text)
        if known is not None:
            canonical, status, conf = known, STATUS_PRODUCTION, 1.0
        else:
            key = _slug(low)
            if not key:
                return None
            canonical = self._alias_key_to_canonical.setdefault(key, key)
            status, conf = STATUS_CANDIDATE, 0.0

        sym = self._by_canonical.get(canonical)
        if sym is None:
            sym = Symbol(
                id=_symbol_id(canonical), canonical=canonical, status=status,
                source="legend", created_from=created_from, confidence=conf,
            )
            self._by_canonical[canonical] = sym
        if low not in sym.aliases:
            sym.aliases.append(low)
        return sym

    def symbols(self) -> list[Symbol]:
        return list(self._by_canonical.values())

    def candidates(self) -> list[Symbol]:
        return [s for s in self._by_canonical.values()
                if s.status == STATUS_CANDIDATE]
