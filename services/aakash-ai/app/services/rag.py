"""Retrieve a small set of relevant electrical knowledge for one drawing.

Lexical matching, abbreviation expansion, and optional embeddings run together.
A similar picture or a weak paraphrase is not treated as proof of meaning.
"""

from __future__ import annotations

import hashlib
import logging
import time
from dataclasses import dataclass, field
from typing import Any, Protocol

from app.services.symbol_identity import canonical_label, hashes_look_similar, normalize_label

logger = logging.getLogger(__name__)

ABBREVIATIONS = {
    "mcb": "miniature circuit breaker",
    "mccb": "molded case circuit breaker",
    "gfci": "ground fault circuit interrupter receptacle",
    "gfi": "ground fault receptacle",
    "emt": "electrical metallic tubing conduit",
    "rcbo": "residual current breaker",
    "spd": "surge protective device",
    "ats": "automatic transfer switch",
    "vfd": "variable frequency drive",
}

_STOPWORDS = {
    "and",
    "the",
    "sheet",
    "plan",
    "page",
    "floor",
    "with",
    "for",
    "this",
    "from",
    "drawing",
    "electrical",
}

_CATEGORY_HINTS = {
    "lighting": ("lighting", "luminaire", "fixture"),
    "power": ("power", "receptacle", "disconnect"),
    "fire_alarm": ("fire alarm", "smoke detector"),
    "distribution": ("panelboard", "switchboard", "distribution board"),
    "grounding": ("grounding", "earthing", "bonding"),
}

_TRUSTED_STATUSES = {"confirmed", "legend_extracted"}
_BLOCKED_STATUSES = {"pending", "rejected", "needs_review"}


class EmbeddingUnavailable(Exception):
    """Embeddings could not be produced. Callers continue with text matching."""


class Embedder(Protocol):
    model: str

    def embed(self, texts: list[str]) -> list[list[float]]: ...


class EmbeddingCache(Protocol):
    def get_many(self, model: str, hashes: list[str]) -> dict[str, list[float]]: ...

    def put_many(self, model: str, rows: list[tuple[str, list[float]]]) -> None: ...


@dataclass(frozen=True)
class RetrievalQuery:
    text: str
    terms: frozenset[str]
    categories: frozenset[str]
    perceptual_hashes: tuple[str, ...] = ()

    def embed_text(self) -> str:
        """Embed the distinctive terms, not the whole sheet, so one symbol is not diluted."""
        distinctive = [term for term in sorted(self.terms) if len(term) >= 3]
        if distinctive:
            return " ".join(distinctive)[:1000]
        return self.text[:1000]


@dataclass
class KnowledgeCandidate:
    symbol: str | None
    description: str
    category: str
    component_type: str | None
    confidence: float | None
    verified: bool
    verification_status: str
    source_filename: str | None
    source_page: int | None
    image_path: str | None
    perceptual_hash: str | None = None

    def embed_text(self) -> str:
        parts = [self.symbol, self.description, self.component_type, self.category]
        return " ".join(part.strip() for part in parts if part and str(part).strip())[:1000]

    def as_record(self, score: float) -> dict[str, Any]:
        return {
            "symbol": self.symbol,
            "description": (self.description or "")[:240],
            "category": self.category,
            "component_type": self.component_type,
            "confidence": self.confidence,
            "verified": self.verified,
            "verification_status": self.verification_status,
            "source_filename": self.source_filename,
            "source_page": self.source_page,
            "image_path": self.image_path,
            "relevance": "high" if score >= 0.8 else "supporting",
        }


@dataclass
class RetrievalReport:
    records: list[dict[str, Any]]
    status: str
    candidate_count: int = 0
    returned_count: int = 0
    cache_hits: int = 0
    cache_misses: int = 0
    elapsed_ms: int = 0
    scores: list[float] = field(default_factory=list)

    @staticmethod
    def empty(status: str) -> RetrievalReport:
        return RetrievalReport(records=[], status=status)


def content_hash(model: str, text: str) -> str:
    normalized = " ".join(canonical_label(text).split())
    return hashlib.sha256(f"{model}\n{normalized}".encode()).hexdigest()


def tokens(value: str | None) -> set[str]:
    return {token for token in normalize_label(value).split() if len(token) >= 2 and token not in _STOPWORDS}


def expand_terms(terms: set[str]) -> set[str]:
    expanded = set(terms)
    for term in terms:
        gloss = ABBREVIATIONS.get(term)
        if gloss:
            expanded |= tokens(gloss)
    return expanded


def expand_abbreviations(text: str) -> str:
    return " ".join(ABBREVIATIONS[token] for token in tokens(text) if token in ABBREVIATIONS)


def infer_categories(text: str) -> frozenset[str]:
    folded = (text or "").casefold()
    found = {name for name, hints in _CATEGORY_HINTS.items() if any(hint in folded for hint in hints)}
    return frozenset(found)


def query_from_text(text: str, perceptual_hashes: tuple[str, ...] = ()) -> RetrievalQuery:
    body = (text or "")[:8000]
    gloss = expand_abbreviations(body)
    return RetrievalQuery(
        text=body,
        terms=frozenset(tokens(f"{body} {gloss}")),
        categories=infer_categories(body),
        perceptual_hashes=perceptual_hashes,
    )


def build_retrieval_query(pages: list[Any], classifications: list[Any]) -> RetrievalQuery:
    """Use electrical sheets and legend sheets. Other disciplines stay out of the query."""
    relevant = {
        item.page_number
        for item in classifications
        if getattr(item, "relevance", None) == "electrical" or getattr(item, "legend_hint", False)
    }
    chunks = []
    for page in pages:
        if getattr(page, "page_number", None) in relevant:
            chunks.append(getattr(page, "text", "") or "")
    return query_from_text("\n".join(chunks))


def token_match(left: str, right: str) -> bool:
    if left == right:
        return True
    short, long = (left, right) if len(left) <= len(right) else (right, left)
    if len(short) < 5 or not long.startswith(short):
        return False
    return len(short) / len(long) >= 0.75


def is_retrievable(candidate: KnowledgeCandidate) -> bool:
    if candidate.verification_status in _BLOCKED_STATUSES:
        return False
    return candidate.verification_status in _TRUSTED_STATUSES


def lexical_score(query: RetrievalQuery, candidate: KnowledgeCandidate) -> float:
    query_tokens = canonical_label(query.text).split()
    symbol = canonical_label(candidate.symbol)
    if symbol and symbol in query.terms:
        return 0.98
    for value in (candidate.description, candidate.component_type):
        label = canonical_label(value)
        if label and _phrase_in(label.split(), query_tokens):
            return 1.0
    candidate_terms = expand_terms(
        tokens(candidate.symbol)
        | tokens(candidate.description)
        | tokens(candidate.component_type)
        | tokens(candidate.category)
    )
    query_terms = expand_terms(set(query.terms))
    if not candidate_terms or not query_terms:
        return 0.0
    matched = [term for term in candidate_terms if any(token_match(term, other) for other in query_terms)]
    if not matched:
        return 0.0
    strong = [term for term in matched if len(term) >= 6]
    if len(matched) >= 2 or len(candidate_terms) == 1:
        return round(0.55 + 0.4 * (len(matched) / len(candidate_terms)), 4)
    if strong:
        return 0.62
    return 0.36


def score_match(
    query: RetrievalQuery,
    candidate: KnowledgeCandidate,
    *,
    semantic: float | None,
    min_score: float,
    semantic_threshold: float,
) -> float | None:
    if not is_retrievable(candidate):
        return None
    lexical = lexical_score(query, candidate)
    if _visual_conflict(query, candidate, lexical):
        return None
    base = lexical
    if semantic is not None and semantic >= semantic_threshold:
        base = max(base, round(semantic * 0.9, 4))
    if base < min_score:
        return None
    if candidate.verified:
        base = min(1.0, base + 0.05)
    category = canonical_label(candidate.category).replace(" ", "_")
    if category and category in query.categories:
        base = min(1.0, base + 0.03)
    return round(base, 4)


def select_knowledge(
    candidates: list[KnowledgeCandidate],
    query: RetrievalQuery,
    *,
    limit: int,
    min_score: float,
    semantic_threshold: float,
    embedder: Embedder | None = None,
    cache: EmbeddingCache | None = None,
) -> RetrievalReport:
    started = time.perf_counter()
    trusted = [item for item in candidates if is_retrievable(item)]
    if not query.text.strip() and not query.terms and not query.perceptual_hashes:
        return RetrievalReport(
            records=[],
            status="lexical_only",
            candidate_count=len(trusted),
            elapsed_ms=_elapsed(started),
        )

    vectors: dict[int, list[float] | None] = {}
    query_vector: list[float] | None = None
    cache_hits = 0
    cache_misses = 0
    status = "lexical_only"
    if embedder is not None and trusted and query.embed_text().strip():
        texts = [query.embed_text(), *[item.embed_text() for item in trusted]]
        embedded, cache_hits, cache_misses, embed_status = embed_texts(texts, embedder, cache)
        status = "used" if embed_status == "ok" else "partial"
        query_vector = embedded[0]
        vectors = {index: embedded[index + 1] for index in range(len(trusted))}

    ranked: list[tuple[KnowledgeCandidate, float]] = []
    for index, candidate in enumerate(trusted):
        semantic = _cosine(query_vector, vectors.get(index)) if query_vector is not None else None
        score = score_match(
            query,
            candidate,
            semantic=semantic,
            min_score=min_score,
            semantic_threshold=semantic_threshold,
        )
        if score is not None:
            ranked.append((candidate, score))
    ranked.sort(key=lambda item: (item[0].verified, item[1]), reverse=True)

    selected: list[tuple[KnowledgeCandidate, float]] = []
    seen: set[tuple[str, str]] = set()
    for candidate, score in ranked:
        key = (
            canonical_label(candidate.component_type or candidate.description or candidate.symbol),
            canonical_label(candidate.symbol),
        )
        if key in seen:
            continue
        seen.add(key)
        selected.append((candidate, score))
        if len(selected) >= limit:
            break
    records = [candidate.as_record(score) for candidate, score in selected]
    report = RetrievalReport(
        records=records,
        status=status,
        candidate_count=len(trusted),
        returned_count=len(records),
        cache_hits=cache_hits,
        cache_misses=cache_misses,
        elapsed_ms=_elapsed(started),
        scores=[score for _, score in selected],
    )
    logger.info(
        "rag status=%s candidates=%s returned=%s cache_hits=%s cache_misses=%s elapsed_ms=%s",
        report.status,
        report.candidate_count,
        report.returned_count,
        report.cache_hits,
        report.cache_misses,
        report.elapsed_ms,
    )
    return report


def embed_texts(
    texts: list[str],
    embedder: Embedder,
    cache: EmbeddingCache | None,
) -> tuple[list[list[float] | None], int, int, str]:
    """Return one vector per text. Blank text stays empty and is not sent to the provider."""
    model = embedder.model
    hashes = [content_hash(model, text) if text.strip() else "" for text in texts]
    found: dict[str, list[float]] = {}
    lookup = [digest for digest in dict.fromkeys(hashes) if digest]
    if cache is not None and lookup:
        found = cache.get_many(model, lookup)
    hits = sum(1 for digest in lookup if digest in found)
    missing = [digest for digest in lookup if digest not in found]
    misses = len(missing)
    produced: dict[str, list[float]] = {}
    status = "ok"
    if missing:
        digest_to_text = {digest: text for text, digest in zip(texts, hashes) if digest in missing}
        try:
            vectors = embedder.embed([digest_to_text[digest] for digest in missing])
        except EmbeddingUnavailable:
            logger.warning("rag embeddings unavailable; text matching will be used")
            vectors = []
            status = "unavailable"
        if status == "ok" and len(vectors) != len(missing):
            status = "partial"
            vectors = []
        if status == "ok":
            produced = {digest: vector for digest, vector in zip(missing, vectors)}
            if cache is not None and produced:
                cache.put_many(model, list(produced.items()))
    combined = {**found, **produced}
    aligned = [combined.get(digest) if digest else None for digest in hashes]
    if status == "unavailable":
        return aligned, hits, misses, "unavailable"
    if any(digest and digest not in combined for digest in hashes):
        return aligned, hits, misses, "partial"
    return aligned, hits, misses, "ok"


class MemoryEmbeddingCache:
    def __init__(self) -> None:
        self.rows: dict[tuple[str, str], list[float]] = {}

    def get_many(self, model: str, hashes: list[str]) -> dict[str, list[float]]:
        return {digest: self.rows[(model, digest)] for digest in hashes if (model, digest) in self.rows}

    def put_many(self, model: str, rows: list[tuple[str, list[float]]]) -> None:
        for digest, vector in rows:
            self.rows[(model, digest)] = vector


def _phrase_in(phrase: list[str], query_tokens: list[str]) -> bool:
    if not phrase or not query_tokens:
        return False
    if len(phrase) == 1:
        return any(token_match(phrase[0], token) for token in query_tokens)
    width = len(phrase)
    return any(query_tokens[index : index + width] == phrase for index in range(len(query_tokens) - width + 1))


def _visual_conflict(query: RetrievalQuery, candidate: KnowledgeCandidate, lexical: float) -> bool:
    """A lookalike symbol is reused only when the wording also agrees."""
    if not query.perceptual_hashes or not candidate.perceptual_hash:
        return False
    similar = any(hashes_look_similar(item, candidate.perceptual_hash) for item in query.perceptual_hashes)
    return similar and lexical < 0.8


def _cosine(left: list[float] | None, right: list[float] | None) -> float | None:
    if not left or not right or len(left) != len(right):
        return None
    dot = sum(a * b for a, b in zip(left, right))
    left_norm = sum(a * a for a in left) ** 0.5
    right_norm = sum(b * b for b in right) ** 0.5
    if left_norm == 0 or right_norm == 0:
        return None
    return dot / (left_norm * right_norm)


def _elapsed(started: float) -> int:
    return int((time.perf_counter() - started) * 1000)
