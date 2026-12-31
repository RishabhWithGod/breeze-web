"""Cached text embeddings for electrical symbol retrieval.

The provider call is skipped when the same model and text were embedded before.
Tests never construct the live client: build_embedder stays idle under pytest,
and unit tests pass a fake embedder instead.
"""

from __future__ import annotations

import logging
import os
import time
from typing import Callable

from sqlalchemy import select
from sqlalchemy.exc import IntegrityError, SQLAlchemyError
from sqlalchemy.orm import Session

from app.core.config import settings
from app.models.extraction import ElectricalKnowledgeEmbedding
from app.services.openai_usage import record_embedding_usage, timed_ms
from app.services.rag import EmbeddingUnavailable

logger = logging.getLogger(__name__)


class OpenAIEmbedder:
    def __init__(
        self,
        *,
        model: str | None = None,
        api_key: str | None = None,
        max_retries: int | None = None,
        batch_size: int | None = None,
        sleeper: Callable[[float], None] = time.sleep,
        complete: Callable[[list[str], str], list[list[float]]] | None = None,
    ) -> None:
        self.model = model or settings.rag_embedding_model
        self.api_key = settings.openai_api_key if api_key is None else api_key
        self.max_retries = settings.openai_max_retries if max_retries is None else max_retries
        self.batch_size = max(1, settings.rag_embed_batch_size if batch_size is None else batch_size)
        self.sleeper = sleeper
        self._complete = complete

    def embed(self, texts: list[str]) -> list[list[float]]:
        if not texts:
            return []
        vectors: list[list[float]] = []
        for start in range(0, len(texts), self.batch_size):
            vectors.extend(self._embed_with_retries(texts[start : start + self.batch_size]))
        return vectors

    def _embed_with_retries(self, texts: list[str]) -> list[list[float]]:
        delay = 0.5
        last_error: Exception | None = None
        attempts = max(1, self.max_retries)
        for attempt in range(1, attempts + 1):
            try:
                return self._embed_once(texts)
            except EmbeddingUnavailable as exc:
                last_error = exc
                if attempt == attempts:
                    break
                logger.warning("Embedding attempt %s failed: %s", attempt, type(exc).__name__)
                self.sleeper(delay)
                delay *= 2
        assert last_error is not None
        raise last_error

    def _embed_once(self, texts: list[str]) -> list[list[float]]:
        if self._complete is not None:
            started = time.perf_counter()
            vectors = self._complete(texts, self.model)
            if len(vectors) != len(texts):
                raise EmbeddingUnavailable("The embedding response did not match the input.")
            record_embedding_usage(
                stage="embeddings",
                model=self.model,
                input_tokens=sum(max(1, len(text.split())) for text in texts),
                duration_ms=timed_ms(started),
                note="test_or_injected_embedder",
            )
            return vectors
        if not self.api_key:
            raise EmbeddingUnavailable("OPENAI_API_KEY is not configured.")
        try:
            from openai import APIConnectionError, APITimeoutError, InternalServerError, OpenAI, RateLimitError
        except ImportError as exc:
            raise EmbeddingUnavailable("The OpenAI client library is not installed.") from exc
        client = OpenAI(api_key=self.api_key)
        started = time.perf_counter()
        try:
            response = client.embeddings.create(model=self.model, input=texts)
        except (APIConnectionError, APITimeoutError, RateLimitError, InternalServerError) as exc:
            raise EmbeddingUnavailable("The embedding request failed.") from exc
        except Exception as exc:
            raise EmbeddingUnavailable("The embedding request failed.") from exc
        usage = getattr(response, "usage", None)
        record_embedding_usage(
            stage="embeddings",
            model=self.model,
            input_tokens=int(getattr(usage, "total_tokens", 0) or getattr(usage, "prompt_tokens", 0) or 0),
            duration_ms=timed_ms(started),
        )
        ordered = sorted(response.data, key=lambda item: item.index)
        return [list(item.embedding) for item in ordered]


class SqlEmbeddingCache:
    """Content-hash cache. A missing table disables the cache for this session only."""

    def __init__(self, db: Session) -> None:
        self.db = db
        self.disabled = False

    def get_many(self, model: str, hashes: list[str]) -> dict[str, list[float]]:
        if self.disabled or not hashes:
            return {}
        try:
            with self.db.begin_nested():
                rows = list(
                    self.db.scalars(
                        select(ElectricalKnowledgeEmbedding).where(
                            ElectricalKnowledgeEmbedding.embedding_model == model,
                            ElectricalKnowledgeEmbedding.content_hash.in_(hashes),
                        )
                    ).all()
                )
        except SQLAlchemyError:
            logger.warning("rag embedding cache read failed")
            self.disabled = True
            return {}
        return {row.content_hash: [float(value) for value in row.embedding] for row in rows}

    def put_many(self, model: str, rows: list[tuple[str, list[float]]]) -> None:
        if self.disabled or not rows:
            return
        for digest, vector in rows:
            row = ElectricalKnowledgeEmbedding(
                content_hash=digest,
                embedding_model=model,
                dimensions=len(vector),
                embedding=vector,
            )
            try:
                with self.db.begin_nested():
                    self.db.add(row)
                    self.db.flush()
            except IntegrityError:
                continue
            except SQLAlchemyError:
                logger.warning("rag embedding cache write failed")
                self.disabled = True
                return


def build_embedder() -> OpenAIEmbedder | None:
    """Live embeddings for a real extraction. The test suite does not call the provider."""
    if os.environ.get("PYTEST_CURRENT_TEST"):
        return None
    if not settings.rag_enabled or not settings.rag_embeddings_enabled or not settings.openai_api_key:
        return None
    return OpenAIEmbedder()
