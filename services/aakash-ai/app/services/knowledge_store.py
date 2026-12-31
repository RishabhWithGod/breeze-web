"""Store and retrieve electrical symbol knowledge without keeping whole PDFs."""

from __future__ import annotations

import logging
from pathlib import Path
from typing import Any, Protocol

from sqlalchemy.orm import Session

from app.core.config import settings
from app.models.extraction import ElectricalSymbolConcept, ElectricalSymbolVariant
from app.schemas.extraction import ExtractionLegendSymbol, LegendSymbol
from app.services.embeddings import SqlEmbeddingCache
from app.services.rag import (
    Embedder,
    KnowledgeCandidate,
    RetrievalQuery,
    RetrievalReport,
    embed_texts,
    select_knowledge,
)
from app.services.symbol_catalog import confirmed_feedback, record_legend_entry, trusted_variants
from app.services.symbol_images import absolute_image_path, crop_legend_symbol
from app.services.vision_image import prefer_raster_path

logger = logging.getLogger(__name__)

CONFIDENCE_FLOOR = 0.6


def crop_symbol(pdf_path: Path, symbol: LegendSymbol, destination: Path) -> str | None:
    """Crop a legend glyph and return a durable private-storage key when possible."""
    return crop_legend_symbol(pdf_path, symbol, destination)


def _record(
    *,
    symbol: str | None,
    description: str,
    category: str,
    component_type: str | None,
    confidence: float | None,
    verified: bool,
    source_filename: str | None,
    source_page: int | None,
    image_path: str | None,
) -> dict[str, Any]:
    return {
        "symbol": symbol,
        "description": description,
        "category": category,
        "component_type": component_type,
        "confidence": confidence,
        "verified": verified,
        "source_filename": source_filename,
        "source_page": source_page,
        "image_path": image_path,
    }


def _candidate(item: dict[str, Any], status: str, *, verified: bool) -> KnowledgeCandidate:
    return KnowledgeCandidate(
        symbol=item.get("symbol"),
        description=item.get("description") or "",
        category=item.get("category") or "electrical",
        component_type=item.get("component_type"),
        confidence=item.get("confidence"),
        verified=verified,
        verification_status=status,
        source_filename=item.get("source_filename"),
        source_page=item.get("source_page"),
        image_path=item.get("image_path"),
        perceptual_hash=item.get("perceptual_hash"),
    )


def extraction_legend_symbol(
    symbol: LegendSymbol,
    *,
    observation_id: str | None = None,
    symbol_variant_id: str | None = None,
    verification_status: str | None = None,
) -> ExtractionLegendSymbol:
    """Public legend row for the extraction result (no private storage paths)."""
    has_image = bool(
        symbol_variant_id
        or absolute_image_path(symbol.image_path)
        or absolute_image_path(symbol.svg_path)
        or symbol.image_path
        or symbol.svg_path
    )
    image_url = f"/api/v1/electrical/symbols/{symbol_variant_id}/image" if symbol_variant_id else None
    return ExtractionLegendSymbol(
        symbol=symbol.symbol,
        description=symbol.description,
        category=symbol.category,
        component_type=symbol.component_type,
        specifications=dict(symbol.specifications or {}),
        page=symbol.page,
        sheet_number=symbol.sheet_number,
        bounding_box=symbol.bounding_box,
        confidence=symbol.confidence,
        observation_id=observation_id,
        symbol_variant_id=symbol_variant_id,
        verification_status=verification_status,
        has_image=has_image,
        image_url=image_url if has_image and image_url else None,
    )


class KnowledgeStore(Protocol):
    def retrieve(self, limit: int = 20, query: RetrievalQuery | None = None) -> list[dict[str, Any]]: ...

    def retrieve_report(self, limit: int = 20, query: RetrievalQuery | None = None) -> RetrievalReport: ...

    def remember_legend(
        self,
        *,
        job_id: str,
        filename: str,
        symbols: list[LegendSymbol],
        pdf_path: Path,
        crop_dir: Path,
    ) -> list[ExtractionLegendSymbol]: ...


class InMemoryKnowledgeStore:
    def __init__(self, embedder: Embedder | None = None) -> None:
        self.symbols: list[dict[str, Any]] = []
        self.examples: list[dict[str, Any]] = []
        self.embedder = embedder
        self.cache = None

    def retrieve(self, limit: int = 20, query: RetrievalQuery | None = None) -> list[dict[str, Any]]:
        return self.retrieve_report(limit=limit, query=query).records

    def retrieve_report(self, limit: int = 20, query: RetrievalQuery | None = None) -> RetrievalReport:
        if query is None:
            records = self._recent(limit)
            return RetrievalReport(
                records=records,
                status="lexical_only",
                candidate_count=len(records),
                returned_count=len(records),
            )
        return select_knowledge(
            self._candidates(),
            query,
            limit=limit,
            min_score=settings.rag_min_score,
            semantic_threshold=settings.rag_semantic_threshold,
            embedder=self.embedder,
            cache=self.cache,
        )

    def _recent(self, limit: int) -> list[dict[str, Any]]:
        confirmed = [
            _record(
                symbol=item.get("symbol"),
                description=item["description"],
                category=item["category"],
                component_type=item.get("component_type"),
                confidence=item.get("confidence"),
                verified=True,
                source_filename=item.get("source_filename"),
                source_page=item.get("source_page"),
                image_path=item.get("image_path"),
            )
            for item in self.examples
            if item.get("review_status") == "confirmed"
        ]
        learned = [
            _record(
                symbol=item.get("symbol"),
                description=item["description"],
                category=item["category"],
                component_type=item.get("component_type"),
                confidence=item.get("confidence"),
                verified=False,
                source_filename=item.get("source_filename"),
                source_page=item.get("source_page"),
                image_path=item.get("image_path"),
            )
            for item in self.symbols
            if (item.get("confidence") or 0) >= CONFIDENCE_FLOOR
        ]
        return (confirmed + learned)[:limit]

    def _candidates(self) -> list[KnowledgeCandidate]:
        candidates = [
            _candidate(item, "confirmed", verified=True)
            for item in self.examples
            if item.get("review_status") == "confirmed"
        ]
        for item in self.symbols:
            trusted = (item.get("confidence") or 0) >= CONFIDENCE_FLOOR
            candidates.append(
                _candidate(item, "legend_extracted" if trusted else "pending", verified=False)
            )
        return candidates

    def remember_legend(
        self,
        *,
        job_id: str,
        filename: str,
        symbols: list[LegendSymbol],
        pdf_path: Path,
        crop_dir: Path,
    ) -> list[ExtractionLegendSymbol]:
        stored: list[ExtractionLegendSymbol] = []
        for index, symbol in enumerate(symbols, start=1):
            image_path = symbol.image_path or symbol.svg_path
            if not image_path:
                image_path = crop_symbol(pdf_path, symbol, crop_dir / f"symbol-{index:03d}.png")
            if image_path and image_path != symbol.image_path:
                symbol = symbol.model_copy(update={"image_path": image_path})
            entry = {
                "symbol": symbol.symbol,
                "description": symbol.description,
                "category": symbol.category,
                "component_type": symbol.component_type,
                "confidence": symbol.confidence,
                "source_filename": filename,
                "source_page": symbol.page,
                "image_path": image_path,
                "svg_path": symbol.svg_path,
                "job_id": job_id,
            }
            if not any(
                item.get("symbol") == entry["symbol"] and item.get("description") == entry["description"]
                for item in self.symbols
            ):
                self.symbols.append(entry)
            self.examples.append({**entry, "review_status": "pending"})
            stored.append(
                extraction_legend_symbol(
                    symbol,
                    verification_status="legend_extracted" if image_path else "pending",
                )
            )
        return stored


class SqlKnowledgeStore:
    def __init__(self, db: Session, embedder: Embedder | None = None) -> None:
        self.db = db
        self.embedder = embedder
        self.cache = SqlEmbeddingCache(db)

    def retrieve(self, limit: int = 20, query: RetrievalQuery | None = None) -> list[dict[str, Any]]:
        return self.retrieve_report(limit=limit, query=query).records

    def retrieve_report(self, limit: int = 20, query: RetrievalQuery | None = None) -> RetrievalReport:
        if query is None:
            records = self._recent(limit)
            return RetrievalReport(
                records=records,
                status="lexical_only",
                candidate_count=len(records),
                returned_count=len(records),
            )
        return select_knowledge(
            self._candidates(settings.rag_candidate_limit),
            query,
            limit=limit,
            min_score=settings.rag_min_score,
            semantic_threshold=settings.rag_semantic_threshold,
            embedder=self.embedder,
            cache=self.cache,
        )

    def _recent(self, limit: int) -> list[dict[str, Any]]:
        records: list[dict[str, Any]] = []
        for row in confirmed_feedback(self.db, limit):
            verified = row.verified_interpretation or {}
            if not verified.get("description") and not verified.get("symbol"):
                continue
            records.append(
                _record(
                    symbol=verified.get("symbol"),
                    description=verified.get("description") or "",
                    category=verified.get("category") or "electrical",
                    component_type=verified.get("component_type"),
                    confidence=None,
                    verified=True,
                    source_filename=None,
                    source_page=None,
                    image_path=None,
                )
            )
        if len(records) >= limit:
            return records[:limit]
        for row in trusted_variants(self.db, limit):
            concept = self.db.get(ElectricalSymbolConcept, row.symbol_concept_id)
            records.append(
                _record(
                    symbol=row.symbol_code or row.legend_label,
                    description=row.symbol_description or row.legend_label,
                    category=concept.category if concept is not None else "electrical",
                    component_type=concept.canonical_name if concept is not None else None,
                    confidence=float(row.recognition_confidence) if row.recognition_confidence is not None else None,
                    verified=row.verification_status == "confirmed",
                    source_filename=None,
                    source_page=row.source_page_number,
                    image_path=_vision_image_path(
                        row.symbol_image_path,
                        getattr(row, "normalized_symbol_data", None),
                    ),
                )
            )
        return records[:limit]

    def _candidates(self, limit: int) -> list[KnowledgeCandidate]:
        feedback_rows = confirmed_feedback(self.db, limit)
        covered: set[Any] = set()
        candidates: list[KnowledgeCandidate] = []
        for row in feedback_rows:
            verified = row.verified_interpretation or {}
            description = verified.get("description") or ""
            symbol = verified.get("symbol")
            if not description and not symbol:
                continue
            if row.symbol_variant_id is not None:
                covered.add(row.symbol_variant_id)
            variant = self.db.get(ElectricalSymbolVariant, row.symbol_variant_id) if row.symbol_variant_id else None
            media = variant.normalized_symbol_data if variant is not None else None
            image_key = (
                prefer_raster_path(
                    symbol_image_path=variant.symbol_image_path if variant is not None else None,
                    normalized_symbol_data=media if isinstance(media, dict) else None,
                )
                if variant is not None
                else None
            )
            image = absolute_image_path(image_key) if image_key else None
            candidates.append(
                KnowledgeCandidate(
                    symbol=symbol,
                    description=description or str(symbol),
                    category=verified.get("category") or "electrical",
                    component_type=verified.get("component_type"),
                    confidence=None,
                    verified=True,
                    verification_status="confirmed",
                    source_filename=None,
                    source_page=variant.source_page_number if variant is not None else None,
                    image_path=str(image) if image is not None else None,
                    perceptual_hash=variant.perceptual_hash if variant is not None else None,
                )
            )
        for row in trusted_variants(self.db, limit):
            if row.id in covered or len(candidates) >= limit:
                continue
            concept = self.db.get(ElectricalSymbolConcept, row.symbol_concept_id)
            image_key = prefer_raster_path(
                symbol_image_path=row.symbol_image_path,
                normalized_symbol_data=row.normalized_symbol_data
                if isinstance(row.normalized_symbol_data, dict)
                else None,
            )
            image = absolute_image_path(image_key) if image_key else None
            candidates.append(
                KnowledgeCandidate(
                    symbol=row.symbol_code or row.legend_label,
                    description=row.symbol_description or row.legend_label,
                    category=concept.category if concept is not None else "electrical",
                    component_type=concept.canonical_name if concept is not None else None,
                    confidence=float(row.recognition_confidence) if row.recognition_confidence is not None else None,
                    verified=row.verification_status == "confirmed",
                    verification_status=row.verification_status,
                    source_filename=None,
                    source_page=row.source_page_number,
                    image_path=str(image) if image is not None else None,
                    perceptual_hash=row.perceptual_hash,
                )
            )
        return candidates

    def remember_legend(
        self,
        *,
        job_id: str,
        filename: str,
        symbols: list[LegendSymbol],
        pdf_path: Path,
        crop_dir: Path,
    ) -> list[ExtractionLegendSymbol]:
        del filename
        stored: list[ExtractionLegendSymbol] = []
        for index, symbol in enumerate(symbols, start=1):
            if not (symbol.description or symbol.symbol):
                continue
            image_path = symbol.image_path
            svg_path = symbol.svg_path
            if not image_path and not svg_path:
                image_path = crop_symbol(pdf_path, symbol, crop_dir / f"symbol-{index:03d}.png")
            if image_path and image_path != symbol.image_path:
                symbol = symbol.model_copy(update={"image_path": image_path})
            record = record_legend_entry(
                self.db,
                job_id=job_id,
                label=symbol.description,
                category=symbol.category,
                description=symbol.description,
                symbol_code=symbol.symbol,
                page_number=symbol.page,
                sheet_number=symbol.sheet_number,
                image_path=image_path,
                svg_path=svg_path,
                confidence=symbol.confidence,
            )
            observation = record.observation
            if observation is None:
                stored.append(extraction_legend_symbol(symbol))
                continue
            variant_id = str(observation.symbol_variant_id) if observation.symbol_variant_id else None
            stored.append(
                extraction_legend_symbol(
                    symbol,
                    observation_id=str(observation.id),
                    symbol_variant_id=variant_id,
                    verification_status=observation.verification_status,
                )
            )
        self._warm([symbol.description for symbol in symbols if symbol.description])
        return stored

    def _warm(self, texts: list[str]) -> None:
        if self.embedder is None or not texts:
            return
        try:
            embed_texts(texts, self.embedder, self.cache)
        except Exception:
            logger.warning("rag embedding warm failed")


def _vision_image_path(symbol_image_path: str | None, media: Any) -> str | None:
    """Resolve a filesystem path suitable for vision; prefer raster over SVG."""
    key = prefer_raster_path(
        symbol_image_path=symbol_image_path,
        normalized_symbol_data=media if isinstance(media, dict) else None,
    )
    if not key:
        return None
    resolved = absolute_image_path(key)
    if resolved is not None:
        return str(resolved)
    # Absolute leftovers / missing files: still return non-SVG keys for callers.
    return key if not str(key).casefold().endswith(".svg") else None
