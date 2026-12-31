"""Pydantic models describing the analysis response.

The top-level :class:`AnalysisResult` matches exactly the JSON contract that
``POST /api/upload`` must return.
"""
from __future__ import annotations

from typing import Any

from pydantic import BaseModel, Field


class BoundingBox(BaseModel):
    x: float
    y: float
    w: float
    h: float


class SymbolDetection(BaseModel):
    name: str
    page: int
    bbox: BoundingBox
    confidence: float = Field(ge=0.0, le=1.0)
    source: str  # "vector" | "template" | "vision"
    # The RunVocabulary symbol — i.e. the exact legend ROW — that authorises this
    # detection. Stamped at CREATION time from the template's own identity, not
    # reconstructed afterwards by matching strings: several legend rows can share
    # one legacy canonical class ("3 WAY SWITCH", "4 WAY SWITCH" and "DIMMER" all
    # normalise to "switch"), so a name can never identify the row. Empty when the
    # detection did not come from a legend-derived template (bank fallback, or a
    # vector candidate that cannot be tied to one row) — deliberately left empty
    # rather than guessed, because a wrong id would route a human correction to the
    # wrong symbol.
    legend_symbol_id: str = ""
    # The tag written beside this symbol on the sheet ("S3"), when the drawing has
    # one AND this drawing's legend defines it. ``None`` otherwise — never guessed.
    annotation: str | None = None


class DetectionRef(BaseModel):
    """ONE final detection, addressable from every surface.

    ``id`` is the stable, run-independent detection identity produced by
    :func:`app.services.feedback_memory.detection_id` — derived from the class,
    the page and the quantised box centre, NOT from a position in a list. The same
    value keys this record, the Decision-Trace card and the PDF viewer's box, so
    the three can never drift apart (requirement 7), and it survives into the next
    run of the same drawing so a human decision can be looked up again.

    ``bbox`` is page-raster pixels at ``settings.render_dpi`` — the coordinate
    space the detectors produce, the review crop editor edits in, and the viewer
    overlays on the re-rendered page.
    """

    id: str
    page: int
    bbox: BoundingBox
    confidence: float = Field(ge=0.0, le=1.0)
    # "accepted"  — counted, priced, drawn green
    # "rejected"  — suppressed by human feedback; present only in the audit views
    status: str = "accepted"
    source: list[str] = Field(default_factory=list)
    # "human_verified" | "verified" | "unverified" | "rejected"
    learning_status: str = "unverified"
    # The RunVocabulary symbol this detection was matched to — i.e. the row of the
    # UPLOADED DRAWING'S legend that authorises it. Empty only when no legend row
    # could be tied to the detection, which is itself worth seeing.
    matched_legend_symbol_id: str = ""
    # The drawing annotation that resolved this detection's identity, if any.
    annotation: str | None = None


class SymbolSummary(BaseModel):
    """One aggregated entry per symbol type — the shape returned by the API.

    Raw per-symbol :class:`SymbolDetection` objects are kept internally (and in
    debug output) for processing; the public response carries these rolled-up
    summaries PLUS the per-detection references needed to verify the count
    visually on the drawing.
    """

    name: str
    count: int
    confidence: float = Field(ge=0.0, le=1.0)
    sources: list[str] = Field(default_factory=list)
    # Evidence list (self-learning only) — the independent detector types that
    # corroborate this symbol, e.g. ["legend", "vector", "template"]. Populated
    # by the Evidence Fusion Engine; empty on the fixed-vocabulary (OFF) path.
    evidence: list[str] = Field(default_factory=list)
    # Every FINAL (accepted) detection behind ``count`` — real pipeline boxes, one
    # per counted instance, so "light fixture: 12" can be opened on the PDF and
    # all 12 locations verified. ``count == len(detections)`` whenever the
    # detections are populated; it is never a separate number.
    detections: list[DetectionRef] = Field(default_factory=list)
    # True when there is at least one located detection to draw. A class whose
    # only evidence is a count (no box) cannot be viewed and says so.
    view_on_pdf: bool = False
    # --- legend authority (additive) ------------------------------------------
    # The UPLOADED DRAWING'S own wording for this symbol. ``name`` above remains
    # the detection/canonical identity every existing consumer keys on; this is
    # what a client should be SHOWN, because it is what their legend says.
    # e.g. name="disconnect switch", display_name="SAFETY SWITCH (NON-FUSED)".
    display_name: str = ""
    legend_symbol_id: str = ""
    # True when ``legend_symbol_id`` names only ONE of several legend rows that
    # collapsed onto this class's single template. The id is still useful provenance,
    # but the row's wording is not a truthful label for the whole class.
    identity_is_representative: bool = False
    # "legend"   — the drawing's legend defines this symbol (authoritative)
    # "detected" — detections exist but no legend row could be matched to them
    source: str = "detected"
    # Pages this symbol was found on, ascending. Empty for a zero-count symbol.
    pages: list[int] = Field(default_factory=list)


# --- Evidence Fusion Engine (self-learning) ------------------------------- #
# Confidence is derived from WHICH independent detectors corroborate a symbol,
# not from a simple mean/weighted sum. Each detector has an independent
# reliability; combined confidence is a noisy-OR over the corroborating evidence
# (1 - Π(1 - r)), so agreement between detectors compounds toward certainty while
# a lone weak detector stays low. Reliabilities are per-DETECTOR (no symbol names
# are hard-coded). "legend" evidence = the symbol is defined in the drawing's own
# legend vocabulary.
_SOURCE_RELIABILITY: dict[str, float] = {
    "legend": 0.70,
    "vector": 0.70,
    "template": 0.60,
    "vision": 0.61,
}


def fuse_confidence(evidence: set[str]) -> float:
    """Noisy-OR fusion of the corroborating detectors' reliabilities."""
    p = 1.0
    for src in evidence:
        p *= 1.0 - _SOURCE_RELIABILITY.get(src, 0.5)
    return round(min(0.99, 1.0 - p), 2)


def _vocab_symbol(vocabulary: object | None, symbol_id: str):
    """Look a ``LegendSymbol`` up by id. Used to resolve the identity a detection
    already carries — never to search for one by name."""
    if vocabulary is None or not symbol_id:
        return None
    for s in getattr(vocabulary, "symbols", []) or []:
        if getattr(s, "id", None) == symbol_id:
            return s
    return None


def _detection_id(d: "SymbolDetection") -> str:
    """Fallback identity for a detection the caller did not pre-key. Imported
    lazily so ``schemas`` stays free of service imports at module scope."""
    from app.services.feedback_memory import detection_id
    return detection_id(d.name, d.page, d.bbox)


def summarize_detections(
    detections: list["SymbolDetection"],
    evidence_fusion: bool = False,
    legend_classes: set[str] | None = None,
    detection_ids: dict[int, str] | None = None,
    learning_status: dict[str, str] | None = None,
    vocabulary: object | None = None,
) -> list["SymbolSummary"]:
    """Collapse raw detections into one :class:`SymbolSummary` per symbol name.

    * grouped by *normalized* symbol name (case-insensitive, whitespace-folded)
    * ``count``      — number of detections in the group (post-dedup)
    * ``sources``    — unique detector sources, sorted
    * ``detections`` — one :class:`DetectionRef` per counted instance

    With ``evidence_fusion`` OFF (default) ``confidence`` is the mean detection
    confidence and ``evidence`` stays empty — byte-identical to the fixed pipeline.
    With it ON, the Evidence Fusion Engine sets ``evidence`` (sources plus
    "legend" when the class is in the drawing's legend vocabulary) and derives
    ``confidence`` from that evidence via :func:`fuse_confidence`.

    ``detection_ids`` maps ``id(detection) -> stable detection id`` (the feedback
    layer builds it, so the JSON, the trace and the viewer share one identity);
    when it is not supplied the ids are derived here from the same function, so a
    direct caller still gets addressable detections.
    """
    # Group by LEGEND IDENTITY first, falling back to the class name only for a
    # detection that carries none (item 5). Grouping by name alone would re-merge
    # "3 WAY SWITCH" and "4 WAY SWITCH" the moment their legacy class matched, and
    # grouping by id alone would lose every unresolved detection.
    groups: dict[str, list["SymbolDetection"]] = {}
    for d in detections:
        key = (getattr(d, "legend_symbol_id", "")
               or " ".join(d.name.split()).lower())
        groups.setdefault(key, []).append(d)

    legend_classes = legend_classes or set()
    detection_ids = detection_ids or {}
    learning_status = learning_status or {}
    summaries: list[SymbolSummary] = []
    for items in groups.values():
        name = " ".join(items[0].name.split())
        sources = sorted({i.source for i in items})
        if evidence_fusion:
            evidence = set(sources)
            if " ".join(name.split()).lower() in legend_classes:
                evidence.add("legend")
            confidence = fuse_confidence(evidence)
            evidence_list = sorted(evidence)
        else:
            confidence = round(sum(i.confidence for i in items) / len(items), 2)
            evidence_list = []
        # The legend row that authorises this class.
        #
        # PRIMARY source: the id the detections THEMSELVES carry, stamped by the
        # template matcher from the template's own provenance at creation time.
        # That is authoritative and needs no guessing.
        #
        # FALLBACK: ``vocabulary.match(name)`` by class name, for detections from a
        # path that carries no identity (vector candidates, the fallback bank). The
        # vocabulary refuses to answer when several legend rows share the name, so
        # this fallback cannot invent an identity either.
        carried = {i.legend_symbol_id for i in items if getattr(i, "legend_symbol_id", "")}
        lsym = None
        if len(carried) == 1:
            lsym = _vocab_symbol(vocabulary, next(iter(carried)))
        if lsym is None and vocabulary is not None:
            lsym = vocabulary.match(name)
        lsym_id = getattr(lsym, "id", "") or ""
        refs = [
            DetectionRef(
                id=detection_ids.get(id(i)) or _detection_id(i),
                page=i.page,
                bbox=i.bbox,
                confidence=i.confidence,
                status="accepted",
                source=[i.source],
                learning_status=learning_status.get(
                    detection_ids.get(id(i)) or _detection_id(i), "unverified"),
                # Per DETECTION: its own carried id wins, so a detection is never
                # attributed to a row it did not come from.
                matched_legend_symbol_id=(
                    getattr(i, "legend_symbol_id", "") or lsym_id),
                annotation=getattr(i, "annotation", None),
            )
            for i in items
        ]
        summaries.append(
            SymbolSummary(
                name=name,
                count=len(items),
                confidence=confidence,
                sources=sources,
                evidence=evidence_list,
                detections=refs,
                # A Vision placeholder carries a synthetic 1x1 box, so it is not a
                # real location and must not promise a viewable overlay.
                view_on_pdf=any(i.source != "vision" and i.bbox.w > 1 for i in items),
                display_name=getattr(lsym, "display_name", "") or name,
                legend_symbol_id=lsym_id,
                source="legend" if lsym is not None else "detected",
                pages=sorted({i.page for i in items}),
            )
        )
    # Most-used symbols first (matches symbol_counts ordering).
    summaries.sort(key=lambda s: s.count, reverse=True)
    return summaries


class PanelSchedule(BaseModel):
    page: int
    panel_name: str = ""
    rows: list[dict[str, Any]] = Field(default_factory=list)
    raw_headers: list[str] = Field(default_factory=list)


class EquipmentItem(BaseModel):
    page: int
    tag: str = ""
    description: str = ""
    rating: str = ""
    quantity: int = 1
    extra: dict[str, Any] = Field(default_factory=dict)


class WireSize(BaseModel):
    page: int
    size: str
    context: str = ""
    count: int = 1


class Circuit(BaseModel):
    page: int
    number: str
    description: str = ""
    breaker: str = ""
    panel: str = ""


class BoqLine(BaseModel):
    item: str
    description: str = ""
    quantity: float
    unit: str
    unit_price: float
    subtotal: float


class Estimate(BaseModel):
    subtotal: float = 0.0
    tax_rate: float = 0.0
    tax: float = 0.0
    grand_total: float = 0.0
    currency: str = "USD"
    line_count: int = 0


class NeedsReviewItem(BaseModel):
    """A symbol observation that is NOT accepted into the counts/BOQ yet — a
    Vision discovery of an unknown class, or a detector disagreement (e.g. Vision
    sees more than Vector/Template). Surfaced for human review; never priced.
    """
    name: str
    count: int = 0
    confidence: float = Field(default=0.0, ge=0.0, le=1.0)
    source: str = ""          # which detector raised it (e.g. "vision")
    reason: str = ""          # "discovery" | "disagreement"
    page: int | None = None
    # Human-review crop: the ACTUAL detected symbol image saved inside the run
    # (debug/<run_id>/review/<image_id>), served via /api/review/image/{run_id}/
    # {image_id}. ``None`` when no located detection backs the item (e.g. a pure
    # Vision discovery that was never localised). Additive; default None keeps an
    # empty needs_review list byte-identical on the OFF path.
    image_id: str | None = None
    image_path: str | None = None


class ReviewSummary(BaseModel):
    """What human feedback did to THIS run — the raw → validated → final chain.

    Keeps the three populations distinguishable (requirement 9/20) without letting
    a rejected detection leak into a count: ``final_detections`` is what
    ``symbol_counts``, ``symbols`` and the BOQ are all derived from, and
    ``rejected_count`` is how many candidates human feedback removed on the way
    there. The removed detections themselves are preserved for audit in
    ``debug/<run_id>/feedback.json``, never in the counts.
    """

    feedback_applied: bool = False
    raw_candidates: int = 0
    validated_detections: int = 0
    final_detections: int = 0
    # Candidates removed because they described the SAME physical symbol as
    # another candidate under a different legend identity.
    cross_identity_suppressed: int = 0
    # Region-level gate (sprint 2.4): candidates rejected for falling outside the
    # page's electrical plan region, and candidates on a page whose plan region could
    # not be resolved confidently (kept, but flagged for review).
    # Sprint 2.6 — the discipline scope established for this document, and whether
    # electrical template supply beyond the drawing's own legend was permitted.
    document_scope: str = "not_assessed"
    electrical_supply_allowed: bool = True
    scope_block_reason: str = ""
    region_gate_applied: bool = False
    region_rejected: int = 0
    region_uncertain: int = 0
    rejected_count: int = 0
    rejected_by_reason: dict[str, int] = Field(default_factory=dict)
    renamed_classes: dict[str, str] = Field(default_factory=dict)
    human_verified_detections: int = 0
    positive_exemplars: int = 0
    negative_exemplars: int = 0
    memory_revision: int = 0


class AnalysisResult(BaseModel):
    project_name: str = ""
    pages: int = 0
    # This run's debug/artefact id, and the analysed document's content digest.
    # The digest is what scopes positional feedback memory to one drawing, and it
    # lets the UI ask "has this document been reviewed before?" without guessing
    # from a filename.
    run_id: str = ""
    document_fingerprint: str = ""
    symbol_counts: dict[str, int] = Field(default_factory=dict)
    # Aggregated — one entry per symbol type (raw detections stay internal).
    symbols: list[SymbolSummary] = Field(default_factory=list)
    # Self-learning only (Phase 6): the detected symbols split into review
    # categories. ``symbols`` above still lists EVERY detection (unchanged); these
    # are additive views. All empty on the OFF path.
    #   known_symbols    — in the known/verified vocabulary (priced in the BOQ)
    #   unknown_symbols  — discovered candidates (shown, NOT priced)
    #   rejected_symbols — human-rejected in the library (shown, NOT priced)
    known_symbols: list[SymbolSummary] = Field(default_factory=list)
    unknown_symbols: list[SymbolSummary] = Field(default_factory=list)
    rejected_symbols: list[SymbolSummary] = Field(default_factory=list)
    # Self-learning only: observations held OUT of the counts/BOQ pending review
    # (Vision-discovered unknowns, detector disagreements). Empty on the OFF path.
    needs_review: list[NeedsReviewItem] = Field(default_factory=list)
    # What human feedback did to this run (see :class:`ReviewSummary`).
    review: ReviewSummary = Field(default_factory=ReviewSummary)
    panel_schedules: list[PanelSchedule] = Field(default_factory=list)
    equipment: list[EquipmentItem] = Field(default_factory=list)
    wire_sizes: list[WireSize] = Field(default_factory=list)
    circuits: list[Circuit] = Field(default_factory=list)
    boq: list[BoqLine] = Field(default_factory=list)
    estimate: Estimate = Field(default_factory=Estimate)
    warnings: list[str] = Field(default_factory=list)
    processing_time: float = 0.0
    # Additive, backward-compatible per-stage health signal (Sprint-2 CHANGE 2).
    # Never removes or renames any existing key; carries enumerated status values
    # (e.g. legend: parsed|partial|not_found, template: ok|fallback|none,
    # vision: ok|disabled|skipped, tables: ok|timeout) so missing information is
    # represented as a status rather than an absent/empty field.
    pipeline_status: dict[str, str] = Field(default_factory=dict)


def merge_with_vocabulary(
    summaries: list["SymbolSummary"], vocabulary: object,
) -> list["SymbolSummary"]:
    """Build the FINAL symbol list as ``legend vocabulary ⊎ detected counts``.

    This is the inversion the sprint asks for. Previously the output vocabulary WAS
    the detection result — ``summarize_detections`` groups detections, so a legend
    symbol with no validated detections could not appear and ``count: 0`` was
    indistinguishable from "not in this drawing's vocabulary".

    Now the legend decides WHAT EXISTS and detection decides HOW MANY:

    * every legend symbol appears, in LEGEND ORDER, with ``source: "legend"``;
    * a legend symbol with no detections appears with ``count: 0`` and
      ``detections: []`` — a valid result, not an omission;
    * a detected class the legend does not define is still reported (it is real
      evidence) after the legend symbols, marked ``source: "detected"``.

    Nothing is counted here and nothing is dropped: counts come from the
    detections already validated upstream.
    """
    by_legend: dict[str, "SymbolSummary"] = {}
    extras: list["SymbolSummary"] = []
    for s in summaries:
        if s.legend_symbol_id:
            prior = by_legend.get(s.legend_symbol_id)
            if prior is None:
                by_legend[s.legend_symbol_id] = s
            else:
                # Two detection classes mapped to one legend row: fold them so the
                # legend symbol reports one count, as the legend defines one symbol.
                prior.count += s.count
                prior.detections = list(prior.detections) + list(s.detections)
                prior.sources = sorted(set(prior.sources) | set(s.sources))
                prior.evidence = sorted(set(prior.evidence) | set(s.evidence))
                prior.pages = sorted(set(prior.pages) | set(s.pages))
                prior.view_on_pdf = prior.view_on_pdf or s.view_on_pdf
        else:
            extras.append(s)

    out: list["SymbolSummary"] = []
    for lsym in getattr(vocabulary, "symbols", []) or []:
        hit = by_legend.pop(lsym.id, None)
        if hit is not None:
            # Only adopt the legend WORDING when this class really is that one row.
            # A class whose template collapsed several rows keeps its own name: the
            # winning row's wording would mislabel the whole class (on a real
            # drawing it reported all 27 switches as "DIMMER", the row whose crop
            # happened to be selected). The legend id is still carried for
            # provenance — the label and the provenance are different questions.
            if not getattr(hit, "identity_is_representative", False):
                hit.display_name = lsym.display_name
            hit.legend_symbol_id = lsym.id
            hit.source = "legend"
            out.append(hit)
            continue
        out.append(SymbolSummary(
            name=lsym.canonical_name,
            display_name=lsym.display_name,
            legend_symbol_id=lsym.id,
            count=0,
            confidence=0.0,
            sources=[],
            evidence=["legend"],
            detections=[],
            view_on_pdf=False,
            source="legend",
            pages=[],
        ))
    # A legend symbol whose id no longer resolves (defensive) plus detected-only
    # classes keep their place in the output rather than vanishing.
    out.extend(by_legend.values())
    out.extend(extras)
    return out
