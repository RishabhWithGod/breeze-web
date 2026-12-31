"""The single-request analysis pipeline.

Runs every stage synchronously and returns the final :class:`AnalysisResult`.
There is no queue, no job id, no background worker — call -> result.
"""
from __future__ import annotations

import logging
import threading
import time
import uuid
from collections import defaultdict

from app.config import get_settings
from app.models import schemas
from app.models.schemas import (
    AnalysisResult,
    BoundingBox,
    NeedsReviewItem as SchemaNeedsReviewItem,
    SymbolDetection,
    summarize_detections,
)
from app.services import (
    legend_detector,
    table_extractor,
    template_matcher,
    vector_matcher,
)
from app.services.estimate_engine import (
    build_boq,
    build_estimate,
    count_symbols,
)
from app.services.openai_vision import VisionClient
from app.services.pdf_ingestion import Page, ingest_pdf
from app.utils.debug_io import DebugWriter
from app.utils.geometry import dedupe_detections, resolve_cross_identity

logger = logging.getLogger(__name__)


def _merge_vision_detections(
    located: list[SymbolDetection],
    vision_counts: dict[tuple[int, str], int],
) -> list[SymbolDetection]:
    """Reconcile OpenAI Vision per-(page, class) counts with the located
    (vector + template) detections.

    For each ``(page, class)`` Vision reports, add placeholder detections for
    the *shortfall* over what the located detectors already found on that page:
    overlapping detectors are never double-counted, but classes (or extra
    counts) only Vision saw are still merged into the final detections.

    Behaviour is identical to the previous inline merge — extracted only so the
    Vision→final merge can be unit-tested in isolation.
    """
    located_counts: dict[tuple[int, str], int] = defaultdict(int)
    for d in located:
        located_counts[(d.page, d.name)] += 1

    extra: list[SymbolDetection] = []
    for (page_no, name), vcount in vision_counts.items():
        shortfall = vcount - located_counts.get((page_no, name), 0)
        for i in range(max(0, shortfall)):
            extra.append(
                SymbolDetection(
                    name=name,
                    page=page_no,
                    # Distinct, non-overlapping placeholder boxes (Vision reports
                    # counts, not locations) so they are not collapsed by any
                    # downstream de-duplication.
                    bbox=BoundingBox(x=float(i), y=0.0, w=1.0, h=1.0),
                    confidence=0.4,
                    source="vision",
                )
            )
    return extra


def _extract_tables_with_timeout(pdf_path, document, vision, debug, timeout: float):
    """Run table/schedule extraction under a hard wall-clock budget (CHANGE 2).

    Same contract as the OCR budget: a worker is given ``timeout`` seconds; if it
    overruns, it is abandoned (daemon thread) and the caller continues with an
    EMPTY result — the request never hangs and never fails on this stage.

    A THREAD is used here (not the subprocess the OCR path uses) because the
    stage's inputs — the rendered ``Document`` (large NumPy page images) and the
    stateful ``VisionClient`` (shared call budget / cache, network handles) — are
    not picklable across a process boundary. pdfplumber's stall is I/O-bound, so
    a daemon thread that we stop waiting on is sufficient to unblock the request.

    Returns ``(result, timed_out, error)``. On normal completion the worker's
    exception (if any) is re-raised on the caller thread so existing non-timeout
    behaviour is preserved exactly.
    """
    box: dict = {}

    def _work() -> None:
        try:
            box["result"] = table_extractor.extract_tables(
                pdf_path, document, vision, debug=debug
            )
        except Exception as exc:  # captured; re-raised on the caller thread below
            box["error"] = exc

    worker = threading.Thread(target=_work, name="table-extract", daemon=True)
    worker.start()
    worker.join(timeout)
    if worker.is_alive():
        return None, True, None            # timed out — abandon and continue
    if "error" in box:
        raise box["error"]                 # preserve prior (non-timeout) behaviour
    return box.get("result"), False, None


def _save_review_crops(needs_review, detections, document, run_id, settings) -> int:
    """Save the real detected-symbol crop for each Needs-Review item.

    Builds a ``(page_number, name) -> bbox`` index from the LOCATED detections
    (vector/template bboxes are page-raster pixels) and crops the page raster for
    every review item that has a backing detection, writing
    ``debug/<run_id>/review/symbol_<n>.png`` and stamping ``image_id``/
    ``image_path`` on the item. Items with no located detection (pure Vision
    discoveries) are left with ``image_id=None``. Reads detection outputs only —
    it never alters detection, OCR, fusion or the symbol data in the response."""
    from PIL import Image

    idx: dict[tuple, "BoundingBox"] = {}
    by_name: dict[str, tuple[int, "BoundingBox"]] = {}
    for d in detections:
        if getattr(d, "source", "") == "vision":
            continue  # vision placeholders carry no real location
        idx.setdefault((d.page, d.name.lower()), d.bbox)
        by_name.setdefault(d.name.lower(), (d.page, d.bbox))
    pages = {p.number: p for p in document.unique_pages}

    review_dir = settings.debug_dir / run_id / "review"
    saved = 0
    pad = 4
    for i, item in enumerate(needs_review, 1):
        nm = (item.name or "").lower()
        # Prefer a located detection on the SAME page; else fall back to the same
        # symbol located on ANY page (Vision's page attribution can differ), so
        # more review items show their real crop.
        page_no, bbox = item.page, idx.get((item.page, nm))
        if bbox is None and nm in by_name:
            page_no, bbox = by_name[nm]
        page = pages.get(page_no)
        img = getattr(page, "image", None) if page is not None else None
        if bbox is None or img is None:
            continue
        h_img, w_img = img.shape[:2]
        x0 = max(0, int(bbox.x) - pad)
        y0 = max(0, int(bbox.y) - pad)
        x1 = min(w_img, int(bbox.x + bbox.w) + pad)
        y1 = min(h_img, int(bbox.y + bbox.h) + pad)
        if x1 - x0 < 2 or y1 - y0 < 2:
            continue
        review_dir.mkdir(parents=True, exist_ok=True)
        name = f"symbol_{i:03d}.png"
        Image.fromarray(img[y0:y1, x0:x1]).save(review_dir / name)
        item.image_id = name
        item.image_path = f"review/{name}"
        saved += 1
    logger.info("Human Review | saved %d actual symbol crop(s) to %s",
                saved, review_dir)
    return saved


def analyze_pdf(pdf_path: str, original_name: str = "drawing.pdf") -> AnalysisResult:
    settings = get_settings()
    started = time.perf_counter()
    run_id = uuid.uuid4().hex[:12]
    debug = DebugWriter(run_id)
    # Phase-A review crop editor (debug artefact only). Record where this run's
    # PDF came from — and, unless disabled, keep a copy — so Human Review /
    # Decision Trace can re-render the ORIGINAL page as the source for a manual
    # re-crop. Detection, fusion, counting, BOQ and the response are untouched;
    # a failure here is logged and ignored.
    if debug.enabled:
        try:
            from app.services import review_crop
            review_crop.write_source_manifest(
                run_id, pdf_path, copy_pdf=settings.retain_source_pdf)
        except Exception as exc:
            logger.warning("Review source manifest skipped: %s", exc)
    warnings: list[str] = []
    needs_review: list[SchemaNeedsReviewItem] = []
    # Additive per-stage health signal (CHANGE 2). Populated as stages run; the
    # defaults ensure every key is always present in the response.
    pipeline_status: dict[str, str] = {
        "legend": "not_found", "template": "none", "vector": "ok",
        "vision": "disabled", "tables": "ok",
    }

    # --- Persistent Symbol Library (self-learning only) ------------------ #
    # STEP 1 — construct + load the library ONCE for the whole request and reuse
    # it everywhere (template matching, classification, usage write-back); it is
    # never reloaded per page. OFF path: nothing is constructed, loaded or
    # written here, so behaviour is byte-identical to the fixed pipeline.
    symbol_library = None
    library_snapshot: dict = {"symbols": {}, "alias_index": {}}
    lib_status: dict[str, str] = {}
    lib_alias: dict[str, str] = {}
    _alias_key = None
    # Phase-5 consultant layer (populated after ingest, STEP 1). Both stay None
    # on the OFF path so nothing consultant-related runs.
    consultant = None
    consultant_library = None
    if settings.self_learning:
        from app.services.symbol_library import SymbolLibrary, _alias_key
        symbol_library = SymbolLibrary(settings.symbol_library_dir)
        try:
            library_snapshot = symbol_library.load()
        except Exception:
            library_snapshot = {"symbols": {}, "alias_index": {}}
        lib_status = {c.lower(): (m.get("status") or "")
                      for c, m in library_snapshot["symbols"].items()}
        lib_alias = dict(library_snapshot.get("alias_index", {}))
        logger.info("Loaded Library Symbols: %d", len(library_snapshot["symbols"]))

    # --- Human feedback memory (cross-run) ------------------------------- #
    # Loaded ONCE per request, exactly like the symbol-library snapshot, and read
    # in two places: the matcher (to supply human-verified exemplars) and the
    # finalisation stage (to apply rename / negative / positive memory). An
    # unreadable store loads as empty, so a broken store degrades to "no feedback
    # yet" instead of failing the analysis.
    from app.services.feedback_memory import (
        FeedbackMemory,
        FeedbackSnapshot,
        document_fingerprint,
    )

    doc_fingerprint = document_fingerprint(pdf_path)
    feedback_memory = FeedbackMemory(settings.symbol_library_dir)
    try:
        feedback_snapshot = feedback_memory.load()
    except Exception as exc:
        logger.warning("Feedback memory load skipped: %s", exc)
        feedback_snapshot = FeedbackSnapshot(root=feedback_memory.root)
    if not feedback_snapshot.is_empty:
        logger.info(
            "Human feedback memory | %s | document %s…",
            feedback_snapshot.counts(), doc_fingerprint[:12] or "unknown")

    def _resolve_canon(name: str) -> str | None:
        """STEP 6 — resolve a detected name to its library canonical via the
        alias index (so SD / Smoke Det. / SM DET all map to one symbol), or the
        name itself when it IS a stored canonical, else ``None``."""
        if not settings.self_learning:
            return None
        canon = lib_alias.get(_alias_key(name)) if _alias_key else None
        if canon:
            return canon
        return name if name.lower() in lib_status else None

    # --- Stage 1: ingest ------------------------------------------------- #
    logger.info(
        "Stage 1 - PDF ingestion: start (t+%.1f ms)",
        (time.perf_counter() - started) * 1000,
    )
    _t = time.perf_counter()
    document = ingest_pdf(pdf_path, fallback_name=original_name)
    warnings.extend(document.warnings)
    logger.info(
        "Stage 1 - PDF ingestion: done in %.1f ms (t+%.1f ms)",
        (time.perf_counter() - _t) * 1000,
        (time.perf_counter() - started) * 1000,
    )

    # --- STEP 1: consultant identification (self-learning only) --------- #
    # Reuses the text already extracted at ingest (no new OCR, no AI). It writes
    # ONLY to the consultant layer + debug — never to the AnalysisResult — so the
    # response stays byte-identical for every existing drawing.
    if settings.self_learning:
        try:
            from app.services.consultant_identifier import identify_consultant
            from app.services.consultant_library import ConsultantLibrary

            consultant = identify_consultant(document)
            consultant_library = ConsultantLibrary(settings.consultant_library_dir)
        except Exception as exc:
            logger.warning("Consultant identification skipped: %s", exc)
            consultant = consultant_library = None
        debug.json("consultant.json",
                   {"identified": consultant.to_dict() if consultant else None})

    # --- Stage 2: legend ------------------------------------------------- #
    logger.info(
        "Stage 2 - Legend detection: start (t+%.1f ms)",
        (time.perf_counter() - started) * 1000,
    )
    _t = time.perf_counter()
    legend = legend_detector.detect_legend(document)
    vision = VisionClient()
    if not vision.available:
        warnings.append("OpenAI Vision disabled (no API key) — using CV/OCR only.")

    if legend.page_index is not None:
        legend_page = document.pages[legend.page_index]
        debug.image("legend.png", legend_page.image)
        # Enrich legend with Vision only when the text parse was thin. Vision is
        # CORROBORATION ONLY: an entry is added only when it validates to a
        # recognised electrical device / canonical class. Unknown, generic or
        # hallucinated entries (Generator, UPS, Wind Turbine, …) are rejected so
        # Vision can never expand the vocabulary by itself.
        if len(legend.entries) < 3 and vision.available:
            kept = rejected = 0
            for e in vision.read_legend(legend_page.image):
                symbol = str(e.get("symbol", ""))
                description = str(e.get("description", ""))
                if not legend_detector._is_recognised_device(
                    f"{symbol} {description}"
                ):
                    rejected += 1
                    continue
                legend.entries.append(
                    legend_detector.LegendEntry(
                        symbol_text=symbol,
                        description=description,
                    )
                )
                kept += 1
            if rejected:
                logger.info(
                    "Vision legend enrichment: kept %d validated entr(ies), "
                    "rejected %d unrecognised/hallucinated", kept, rejected,
                )
    else:
        warnings.append("No legend page confidently detected.")
    logger.info(
        "Stage 2 - Legend detection: done in %.1f ms (t+%.1f ms)",
        (time.perf_counter() - _t) * 1000,
        (time.perf_counter() - started) * 1000,
    )
    # --- Document discipline scope ---------------------------------------- #
    # Established ONCE from the document's own text before any electrical template
    # is supplied. A drawing that does not positively establish electrical scope
    # receives no electrical bank / library / consultant templates and no default
    # electrical vocabulary — refusing supply, rather than filtering afterwards.
    doc_scope = None
    if settings.electrical_scope_guard:
        try:
            from app.services import document_scope as _ds
            doc_scope = _ds.classify_document(document, legend)
            debug.json("document_scope.json", doc_scope.to_dict())
            if not doc_scope.fallback_allowed:
                warnings.append(
                    f"Document scope is {doc_scope.classification} — electrical "
                    "template supply refused (see document_scope.json).")
        except Exception as exc:
            logger.warning("Document scope classification skipped: %s", exc)
            doc_scope = None

    # --- Page classification diagnostic ----------------------------------- #
    # Observational only. Records what the page-type classifier concluded beside the
    # page's own drawing evidence, so a set that yields zero drawing pages can be
    # diagnosed instead of inferred from a zero count.
    try:
        from app.services import page_classification_audit as _pca
        debug.json("page_classification.json",
                   _pca.audit(document, legend, doc_scope))
    except Exception as exc:
        logger.warning("Page classification audit skipped: %s", exc)

    # --- Per-symbol detection funnel audit -------------------------------- #
    # Pure accounting over the stages below, so a zero count can be attributed to a
    # stage instead of guessed at. Never affects a result.
    from app.services.detection_audit import DetectionAudit
    audit = DetectionAudit(run_id)
    _drawing_pages = [p.number for p in document.unique_pages
                      if p.index != legend.page_index and p.is_template_candidate]
    audit.record_pages(
        pdf_pages=document.page_count,
        legend_pages=(1 if legend.page_index is not None else 0),
        drawing_pages=_drawing_pages)

    # --- Run vocabulary: THIS drawing's legend is the source of truth -------- #
    # Built ONCE per run from the rows the parser already produced (no extra OCR,
    # no second legend implementation). It decides WHAT SYMBOLS EXIST; detection
    # below decides HOW MANY. ``legend.canonical_vocabulary()`` is deliberately
    # left alone — it gates template supply / Vision / vector matching, and
    # widening it would change detection behaviour and every frozen baseline.
    run_vocabulary = None
    if settings.self_learning:
        try:
            from app.services import legend_vocabulary
            run_vocabulary = legend_vocabulary.build(legend, run_id=run_id)
            # NOTE: written again after template building. The matcher's own legend
            # parse can REGISTER rows this text-line parse never saw (that is the
            # whole raster-legend path), so the artefact written here is the
            # pre-registration view and would report 0 rows for a raster legend.
            debug.json("run_vocabulary_initial.json", run_vocabulary.to_dict())
        except Exception as exc:
            logger.warning("Run vocabulary build skipped: %s", exc)
            run_vocabulary = None

    if legend.page_index is None:
        pipeline_status["legend"] = "not_found"
    else:
        pipeline_status["legend"] = "parsed" if len(legend.entries) >= 3 else "partial"
    pipeline_status["vision"] = "ok" if vision.available else "disabled"

    # --- Stage 3: symbol detection (vector + template + vision, merged) -- #
    # Every enabled detector runs. The located detectors (vector, template) are
    # merged first by spatial non-max-suppression. OpenAI Vision then runs on
    # the plan sheets regardless of how much the CV stages found, and its
    # per-class counts are reconciled with the located counts (max per
    # page+class): overlapping detectors are never double-counted, but classes
    # only one detector saw are still included — the best combined result.
    logger.info(
        "Stage 3 - Vector detection: start (t+%.1f ms)",
        (time.perf_counter() - started) * 1000,
    )
    _t = time.perf_counter()
    located = vector_matcher.extract_vector_symbols(
        document, legend, debug=debug, scope=doc_scope)
    logger.info(
        "Stage 3 - Vector detection: done in %.1f ms (t+%.1f ms)",
        (time.perf_counter() - _t) * 1000,
        (time.perf_counter() - started) * 1000,
    )
    logger.info(
        "Stage 4 - Template matching: start (t+%.1f ms)",
        (time.perf_counter() - started) * 1000,
    )
    _t = time.perf_counter()
    _template_identities: dict = {}
    located += template_matcher.match_templates(
        document, legend, debug=debug, status=pipeline_status, pdf_path=pdf_path,
        library=symbol_library,
        prior_lib=library_snapshot if settings.self_learning else None,
        # STEP 2/3 — consultant templates are the highest-priority supplementary
        # source inside the matcher (gated there by ``consultant_learning``).
        consultant_library=consultant_library,
        consultant_id=consultant.consultant_id if consultant else None,
        # Human-verified exemplars are the highest-priority template source
        # (requirement 14) — they are supplied from the SAME snapshot the
        # finalisation stage reads, so one load serves the whole request.
        feedback=feedback_snapshot if settings.human_feedback_learning else None,
        # The run vocabulary, so each template records the legend ROW it came from
        # and every detection it produces inherits that identity at creation.
        vocabulary=run_vocabulary,
        identities_out=_template_identities,
        scope=doc_scope,
    )
    logger.info(
        "Stage 4 - Template matching: done in %.1f ms (t+%.1f ms)",
        (time.perf_counter() - _t) * 1000,
        (time.perf_counter() - started) * 1000,
    )
    # RAW candidates = every located detection before spatial NMS. Retained as a
    # count so the response can distinguish raw → validated → final.
    raw_candidate_count = len(located)
    # The authoritative vocabulary: after the matcher has registered any legend rows
    # its own parse recovered (the raster-legend path), so a raster legend's rows are
    # actually reflected instead of showing 0.
    if run_vocabulary is not None:
        debug.json("run_vocabulary.json", run_vocabulary.to_dict())
        audit.record_vocabulary(
            run_vocabulary,
            parsed_rows=max(len(legend.entries), len(run_vocabulary.symbols)))
    _supply_meta = _template_identities.pop("__supply__", {}) or {}
    audit.run["document_scope"] = (doc_scope.classification
                                   if doc_scope is not None else "not_assessed")
    audit.run["electrical_supply_allowed"] = _supply_meta.get(
        "electrical_supply_allowed", True)
    audit.run["scope_block_reason"] = _supply_meta.get("scope_block_reason", "")
    audit.run["legend_templates"] = _supply_meta.get("legend_templates", 0)
    audit.run["non_legend_templates"] = _supply_meta.get("non_legend_templates", 0)
    audit.record_templates(_template_identities, pages_searched=_drawing_pages)
    audit.record_candidates(located)

    # --- Plan-region gate (region validation) ----------------------------- #
    # The page-level filter already restricted matching to drawing sheets; this is
    # the REGION-level gate inside those sheets. Computed ONCE per page and cached,
    # so no template triggers region analysis (requirement 15).
    region_report: dict = {"applied": False}
    region_rejected: list = []
    region_uncertain: list = []
    plan_regions_by_page: dict = {}
    if settings.plan_region_gate:
        try:
            from app.services import plan_region
            scales: dict[int, float] = {}
            for pg in document.unique_pages:
                is_legend = pg.index == legend.page_index
                if not is_legend and not pg.is_template_candidate:
                    continue
                plan_regions_by_page[pg.number] = plan_region.detect(
                    pg, legend_page=is_legend)
                scales[pg.number] = float(getattr(pg, "scale", 0.0) or 0.0)
            gate = plan_region.apply_gate(
                located, plan_regions_by_page, scales,
                require_inclusion=settings.plan_region_require_inclusion)
            # UNCERTAIN candidates are KEPT (the page could not be resolved, so
            # dropping them would be as much of a guess as accepting them) and are
            # surfaced for review instead.
            located = list(gate["validated"]) + [d for d, _r in gate["uncertain"]]
            region_rejected = gate["rejected"]
            region_uncertain = gate["uncertain"]
            region_report = {"applied": True, **gate["report"]}
            audit.record_region_gate(region_rejected, region_uncertain)
            debug.json("plan_regions.json", {
                "pages": [r.to_dict() for r in plan_regions_by_page.values()],
                "gate": region_report,
            })
        except Exception as exc:
            logger.warning("Plan-region gate skipped: %s", exc)
            region_report = {"applied": False, "error": str(exc)}
    else:
        debug.json("plan_regions.json", {"gate": {"applied": False,
                                                  "note": "PLAN_REGION_GATE=0"}})

    # --- Drawing-annotation identity resolution --------------------------- #
    # A switch family is drawn as one glyph plus a tag (S / S3 / S4). The glyph
    # cannot separate the variants; the tag can. Both halves of the evidence are
    # required: THIS drawing's legend must define the tag, and the tag must actually
    # be written beside the symbol. Confined to plan sheets — the legend page and
    # every non-drawing sheet are excluded, so legend glyphs and title-block text
    # are never used as evidence.
    annotation_report: dict = {"resolved": 0, "map": {"tokens": {}}}
    if settings.self_learning and run_vocabulary is not None:
        try:
            from app.services import symbol_annotation
            amap = symbol_annotation.build_annotation_map(run_vocabulary)
            page_words: dict[int, list] = {}
            if amap:
                for p in document.unique_pages:
                    if p.index == legend.page_index or not p.is_template_candidate:
                        continue
                    try:
                        page_words[p.number] = template_matcher._words_px(
                            p, template_matcher._to_gray(p.image))
                    except Exception:
                        page_words[p.number] = []
            annotation_report = symbol_annotation.resolve_identities(
                located, page_words, amap, vocabulary=run_vocabulary)
            debug.json("symbol_annotations.json", annotation_report)
        except Exception as exc:
            logger.warning("Annotation identity resolution skipped: %s", exc)

    _before_dedupe = len(located)
    located = dedupe_detections(located, settings.dedupe_iou)
    _dedupe_removed = _before_dedupe - len(located)
    # Cross-identity duplicate resolution. ``dedupe_detections`` above groups by
    # (page, name), which cannot see that one physical symbol matched several
    # different legend rows' templates — the exact risk created by giving every
    # legend row its own template. The key here is purely SPATIAL.
    cross_identity_suppressed: list = []
    if settings.cross_identity_nms:
        before_xi = len(located)
        located, cross_identity_suppressed = resolve_cross_identity(located)
        if cross_identity_suppressed:
            logger.info(
                "cross-identity NMS | %d -> %d detections (%d duplicate(s) of one "
                "physical symbol suppressed across differing legend identities)",
                before_xi, len(located), len(cross_identity_suppressed))
            debug.json("cross_identity_nms.json", {
                "suppressed": len(cross_identity_suppressed),
                "detections": [{
                    "dropped": {"name": d.name, "page": d.page,
                                "bbox": [round(v, 1) for v in
                                         (d.bbox.x, d.bbox.y, d.bbox.w, d.bbox.h)],
                                "confidence": round(float(d.confidence), 3),
                                "legend_symbol_id": d.legend_symbol_id},
                    "in_favour_of": {"name": w.name,
                                     "confidence": round(float(w.confidence), 3),
                                     "legend_symbol_id": w.legend_symbol_id},
                } for d, w in cross_identity_suppressed[:400]],
            })

    audit.record_nms(cross_identity_suppressed, dedupe_removed=_dedupe_removed)
    detections: list[SymbolDetection] = list(located)
    logger.info(
        "Stage 5 - OpenAI Vision: start (t+%.1f ms)",
        (time.perf_counter() - started) * 1000,
    )
    _t = time.perf_counter()
    logger.info("Vision available=%s", vision.available)
    if vision.available:
        vision_counts: dict[tuple[int, str], int] = defaultdict(int)
        # Vision counts *installed devices*, so restrict it to drawing/plan
        # sheets using the SAME page classifier template matching and vector
        # matching use (Strategy-D: ``Page.is_template_candidate``). Legend,
        # specification, schedule, riser, forms, compliance and notes sheets
        # carry no installed devices — running Vision on them only inflates
        # counts. The legend page is always excluded (its glyphs are examples).
        candidate_pages: list[Page] = []
        skipped: list[tuple[int, str]] = []
        for p in document.unique_pages:
            if p.index == legend.page_index:
                skipped.append((p.number, "LEGEND"))
            elif not p.is_template_candidate:
                skipped.append((p.number, p.page_type or "UNCLASSIFIED"))
            else:
                candidate_pages.append(p)
        # CHANGE 3 — no-candidate fallback. If the page classifier marked ZERO
        # drawing pages (a misclassified consultant set), Vision would otherwise
        # skip the whole document. Fall back to every non-legend page that is not
        # a schedule / form / specification / notes / cover / index. Activates
        # ONLY when candidate_pages is empty; normal behaviour is untouched.
        if not candidate_pages:
            from app.services.page_classifier import is_probable_device_page

            fallback = [
                p for p in document.unique_pages
                if p.index != legend.page_index
                and is_probable_device_page(p.page_type)
            ]
            if fallback:
                candidate_pages = fallback
                skipped = [(n, why) for (n, why) in skipped
                           if n not in {p.number for p in fallback}]
                msg = ("No drawing page passed the classifier — Vision using "
                       "page-type fallback on %d page(s)." % len(fallback))
                warnings.append(msg)
                logger.warning("Stage 5 - OpenAI Vision: %s", msg)
        # Bound to the first few plan sheets so table / schedule extraction
        # (Stage 6) keeps part of the shared Vision call budget — unchanged
        # intent, but the slots now go to real drawing sheets only.
        symbol_pages = candidate_pages[:4]
        over_budget = candidate_pages[4:]
        pipeline_status["vision"] = "ok" if symbol_pages else "skipped"

        logger.info(
            "Vision page selection (Strategy-D drawing-page filter):\n"
            "  Vision pages selected: %s\n"
            "  Vision pages skipped : %s",
            [p.number for p in symbol_pages],
            [f"page {n} ({why})" for n, why in skipped]
            + [f"page {p.number} (over 4-sheet budget cap)" for p in over_budget],
        )
        for n, why in skipped:
            logger.info("  - page %d skipped: %s (not a drawing page)", n, why)
        for p in over_budget:
            logger.info(
                "  - page %d skipped: %s (beyond the 4-sheet Vision budget cap)",
                p.number, p.page_type or "DRAWING",
            )
        logger.info(
            "Vision: running identify_symbols on %d page(s): %s",
            len(symbol_pages),
            [p.number for p in symbol_pages],
        )
        # Vision may only corroborate classes that exist in the extracted legend
        # or the supported electrical-symbol vocabulary; anything else is flagged
        # (debug), never counted. ``canonical_vocabulary`` returns the legend's
        # classes, or the supported default set when no legend was parsed.
        allowed = set(legend.canonical_vocabulary())
        vision_unknown: dict[tuple[int, str], int] = defaultdict(int)
        for page in symbol_pages:
            syms = vision.identify_symbols(page.image)
            logger.info(
                "Vision page %d: %d symbol group(s) returned: %s",
                page.number,
                len(syms),
                [(str(s.get("name", "")), s.get("count")) for s in syms],
            )
            for s in syms:
                raw = str(s.get("name", "symbol")).strip()
                if not raw:
                    continue
                # Canonicalise to a legend class where possible (exact whole-token
                # aliases; "data outlet" no longer collapses into "duplex
                # outlet"). Names outside the allowed vocabulary are flagged.
                name = legend_detector.classify_text(raw) or raw
                cnt = int(s.get("count", 1) or 1)
                if cnt <= 0:
                    continue
                cnt = min(cnt, 500)
                if name in allowed:
                    vision_counts[(page.number, name)] += cnt
                else:
                    vision_unknown[(page.number, name)] += cnt

        # Vision is CORROBORATION ONLY. It never creates counted detections:
        #   * Vision count <= CV count  -> ignored (already corroborated).
        #   * Vision count >  CV count  -> the excess is recorded as
        #     "unverified" and written to debug ONLY; it is excluded from the
        #     detections list, so it never reaches symbol_counts or the BOQ.
        # ``_merge_vision_detections`` computes exactly that per-(page,class)
        # excess; we route it to debug instead of into ``detections``.
        unverified = _merge_vision_detections(located, vision_counts)
        located_counts: dict[tuple[int, str], int] = defaultdict(int)
        for d in located:
            located_counts[(d.page, d.name)] += 1
        debug.json(
            "vision_unverified.json",
            {
                "policy": "vision is corroboration only; excluded from BOQ",
                "vision_counts": {f"{p}|{n}": c for (p, n), c in vision_counts.items()},
                "cv_counts": {f"{p}|{n}": c for (p, n), c in located_counts.items()
                              if (p, n) in vision_counts},
                "unverified_excess": [d.model_dump() for d in unverified],
                "flagged_unknown_classes": {f"{p}|{n}": c
                                            for (p, n), c in vision_unknown.items()},
            },
        )
        logger.info(
            "Vision corroboration: %d unverified excess detection(s) held back "
            "from BOQ across %d class(es); %d flagged unknown-class group(s) "
            "(unverified=%s, unknown=%s)",
            len(unverified),
            len({n for _, n in vision_counts}),
            len(vision_unknown),
            dict(vision_counts),
            dict(vision_unknown),
        )

        # Phase 4 — Vision discovery (self-learning only). Vision keeps its
        # corroboration-only role above (it NEVER overwrites a Vector/Template
        # count), but its two kinds of *held-back* observations are now surfaced
        # for review instead of living only in debug:
        #   * discovery   — an unknown class Vision saw that no detector counts;
        #   * disagreement — Vision counted MORE than Vector/Template did.
        # These go to ``needs_review``; they never touch symbol_counts or the BOQ.
        # OFF path is untouched (this block is skipped), so baselines are exact.
        if settings.self_learning:
            disc_by_class: dict[str, tuple[int, int]] = defaultdict(
                lambda: (0, 0)  # (total_count, max_page)
            )
            vconf = schemas.fuse_confidence({"vision"})
            for (page_no, name), c in vision_unknown.items():
                needs_review.append(SchemaNeedsReviewItem(
                    name=name, count=c, source="vision", reason="discovery",
                    confidence=vconf, page=page_no,
                ))
            # aggregate the held-back excess per (class, page) into ONE entry
            # (``_merge_vision_detections`` returns one detection per excess unit).
            excess: dict[tuple[str, int], int] = defaultdict(int)
            for d in unverified:
                excess[(d.name, d.page)] += 1
            for (name, page_no), c in excess.items():
                needs_review.append(SchemaNeedsReviewItem(
                    name=name, count=c, source="vision", reason="disagreement",
                    confidence=vconf, page=page_no,
                ))
            logger.info(
                "Vision discovery (self-learning) | needs_review=%d "
                "(%d discovery + %d disagreement)",
                len(needs_review), len(vision_unknown), len(unverified),
            )

    logger.info(
        "Stage 5 - OpenAI Vision: done in %.1f ms (t+%.1f ms)",
        (time.perf_counter() - _t) * 1000,
        (time.perf_counter() - started) * 1000,
    )

    # STEP 5 — a symbol the library already knows as APPROVED (verified/
    # production) is accepted, so it never needs review: drop any such Vision
    # discovery / disagreement item. OFF path: needs_review is empty → no-op.
    if settings.self_learning and needs_review:
        kept_review: list[SchemaNeedsReviewItem] = []
        for item in needs_review:
            canon = _resolve_canon(item.name)
            if lib_status.get((canon or item.name).lower(), "") in (
                "verified", "production"
            ):
                logger.info("Library Match: %s — approved, skipped Needs Review",
                            canon or item.name)
                continue
            kept_review.append(item)
        needs_review = kept_review

    # Save the ACTUAL detected symbol crop for each review item into the run
    # (debug/<run_id>/review/symbol_NNN.png) and stamp image_id/image_path on the
    # item, so Human Review renders the real crop — never the library. Uses the
    # located (vector/template) detections' real pixel bboxes; a pure Vision
    # discovery with no located detection keeps image_id=None (no crop exists).
    # Only runs on the self-learning path (needs_review is empty otherwise), so
    # the OFF baseline is byte-identical.
    if settings.self_learning and needs_review:
        try:
            _save_review_crops(needs_review, detections, document, run_id, settings)
        except Exception as exc:
            logger.warning("Review crop capture skipped: %s", exc)

    # --- Stage 4: tables / schedules / wires / circuits ----------------- #
    logger.info(
        "Stage 6 - Table extraction: start (t+%.1f ms)",
        (time.perf_counter() - started) * 1000,
    )
    _t = time.perf_counter()
    tables, tables_timed_out, _ = _extract_tables_with_timeout(
        pdf_path, document, vision, debug, settings.table_timeout_seconds
    )
    if tables_timed_out or tables is None:
        tables = table_extractor.TableExtraction()
        msg = (
            f"Table extraction exceeded {settings.table_timeout_seconds}s budget "
            "— continuing with empty tables."
        )
        warnings.append(msg)
        logger.warning("Stage 6 - Table extraction: %s", msg)
    pipeline_status["tables"] = "timeout" if tables_timed_out else "ok"
    warnings.extend(tables.warnings)
    logger.info(
        "Stage 6 - Table extraction: done in %.1f ms (t+%.1f ms)",
        (time.perf_counter() - _t) * 1000,
        (time.perf_counter() - started) * 1000,
    )

    # --- Stage 6a: human feedback (the consume side of the review loop) --- #
    # THE fix for "feedback is stored but never used". Everything above produced
    # the run's VALIDATED candidates; this stage turns them into FINAL detections
    # using what humans decided in earlier runs:
    #   * a class a human renamed is reported under the name they chose;
    #   * a detection a human rejected is suppressed (positionally on the same
    #     drawing, visually on any drawing) — never by disabling the class;
    #   * an approved / learned detection is labelled human_verified.
    # It runs BEFORE counting, so symbol_counts, symbols and the BOQ below are all
    # derived from the final set — a rejected detection cannot survive anywhere in
    # the response. An empty feedback store makes this a pure labelling pass, which
    # is why it is safe to have on by default.
    validated_count = len(detections)
    feedback_report: dict = {"applied": False}
    outcome = None
    # Gated on ``self_learning`` as well as its own flag. The feedback loop IS part
    # of the learning pipeline, and the OFF path is this codebase's fixed-vocabulary
    # reference — the state every frozen baseline is measured against. Letting
    # stored human decisions reshape counts while SELF_LEARNING=0 made that
    # reference depend on a mutable store, which broke the learning_off baseline and
    # two Vision-containment tests the moment a real review session happened.
    if settings.self_learning and settings.human_feedback_learning:
        try:
            from app.services import feedback_apply
            page_images = {p.number: getattr(p, "image", None)
                           for p in document.unique_pages}
            outcome = feedback_apply.apply_feedback(
                detections, feedback_snapshot, doc_fingerprint=doc_fingerprint,
                page_images=page_images, library_status=lib_status,
                similarity_threshold=settings.feedback_negative_similarity,
                max_suppress_ratio=settings.feedback_negative_max_ratio,
            )
            detections = outcome.detections
            audit.record_negative_memory(outcome.suppressed)
            feedback_report = outcome.report()
            if outcome.used_exemplars:
                try:
                    from app.services.feedback_memory import FeedbackMemory
                    FeedbackMemory(settings.symbol_library_dir).bump_usage(
                        sorted(set(outcome.used_exemplars)))
                except Exception as exc:
                    logger.warning("feedback usage write-back skipped: %s", exc)
        except Exception as exc:
            logger.warning("Human feedback stage skipped: %s", exc)
            outcome = None
    debug.json("feedback.json", {
        "document_fingerprint": doc_fingerprint,
        "memory": feedback_snapshot.counts(),
        "raw_candidates": raw_candidate_count,
        "validated_detections": validated_count,
        **feedback_report,
    })

    audit.record_final(detections)
    try:
        _audit_out = audit.finalize()
        debug.json("detection_audit.json", _audit_out)
        logger.info("\nPer-symbol detection funnel\n%s", audit.table())
    except Exception as exc:
        logger.warning("Detection audit skipped: %s", exc)

    # --- Stage 5: counts ------------------------------------------------- #
    symbol_counts = count_symbols(detections)
    logger.info(
        "final symbols counted=%d across %d classes: %s",
        len(detections),
        len(symbol_counts),
        symbol_counts,
    )

    # --- Stage 6b: output categorisation (self-learning, Phase 6) ------- #
    # Split detections into Known / Unknown / Rejected views and restrict the BOQ
    # to VERIFIED symbols only. ``symbols`` (below) still lists every detection.
    # OFF ⇒ the categories stay empty and the BOQ prices the full counts, exactly
    # as before (byte-identical).
    # Built from the FINAL detections, and carrying one addressable
    # ``DetectionRef`` per counted instance so the count can be verified box by
    # box on the real PDF. The ids come from the feedback stage, so the response,
    # the Decision Trace and the viewer all reference the same detection.
    summary_symbols = summarize_detections(
        detections,
        evidence_fusion=settings.self_learning,
        legend_classes=set(legend.canonical_vocabulary()) if settings.self_learning else None,
        detection_ids=outcome.ids if outcome is not None else None,
        learning_status=outcome.learning_status if outcome is not None else None,
        vocabulary=run_vocabulary,
    )
    # Requirement 4 — the OUTPUT vocabulary is the legend, not the detection set.
    # A legend symbol with zero validated detections is reported with count 0
    # instead of vanishing. Counting, the BOQ and every category view below still
    # operate on the DETECTED classes, so quantities are untouched by this merge.
    detected_only_symbols = list(summary_symbols)
    if run_vocabulary is not None and len(run_vocabulary):
        try:
            summary_symbols = schemas.merge_with_vocabulary(
                summary_symbols, run_vocabulary)
            logger.info(
                "Output vocabulary | %d legend symbol(s) + %d detected-only class(es) "
                "= %d entr(ies); %d reported with count 0",
                len(run_vocabulary),
                sum(1 for s in summary_symbols if s.source == "detected"),
                len(summary_symbols),
                sum(1 for s in summary_symbols if s.count == 0))
        except Exception as exc:
            logger.warning("Vocabulary merge skipped: %s", exc)
            summary_symbols = detected_only_symbols

    known_symbols: list = []
    unknown_symbols: list = []
    rejected_symbols: list = []
    boq_counts = symbol_counts
    if settings.self_learning:
        # STEP 2 — consult the (already-loaded) library before treating a symbol
        # as unknown. Rejected → rejected; approved (verified/production) → known
        # (and skips review); otherwise fall back to the known-vocabulary check,
        # exactly as before. Lookup is alias-aware via ``_resolve_canon``.
        def _category(canon: str | None, name: str) -> str:
            st = lib_status.get((canon or name).lower(), "")
            if st == "rejected":
                return "rejected"
            if st in ("verified", "production"):
                return "known"
            return "known" if legend_detector._is_recognised_device(name) else "unknown"

        boq_counts = {}
        detected_canon: dict[str, str] = {}   # canonical -> first display name
        # Deliberately iterates the DETECTED classes, not the merged output list:
        # a legend symbol with count 0 is evidence of the vocabulary, not evidence
        # of a device, so it must not be priced and must not be raised as unknown.
        for s in detected_only_symbols:
            canon = _resolve_canon(s.name)
            if canon and canon.lower() != s.name.lower():
                logger.info("Alias Resolved: %s -> %s", s.name, canon)
            if canon and canon.lower() in lib_status:
                detected_canon.setdefault(canon, s.name)
            cat = _category(canon, s.name)
            if cat == "known":
                known_symbols.append(s)
                boq_counts[s.name] = symbol_counts.get(s.name, s.count)
            elif cat == "rejected":
                rejected_symbols.append(s)
            else:
                unknown_symbols.append(s)

        # STEP 3 — usage write-back: every library symbol detected this run is
        # bumped once (usage_count += 1, last_seen/updated_at refreshed). Stored
        # templates and aliases are never touched. Only runs under self-learning.
        if symbol_library is not None:
            for canon in detected_canon:
                try:
                    rec = symbol_library.update_symbol(canon, usage_delta=1)
                except Exception:
                    rec = None
                if rec is not None:
                    logger.info("Library Match: %s | usage_count -> %d",
                                canon, rec.get("usage_count", 0))

        # Phase-5 — associate every detected symbol with the identified consultant
        # (stored as a candidate + usage bump). A representative template is
        # pulled from the global library so the consultant store accumulates crops
        # for FUTURE matching; supply only activates once a human approves (the
        # consultant status becomes verified). Never touches the response JSON.
        if consultant is not None and consultant_library is not None and summary_symbols:
            names: dict[str, dict] = {}
            tmpls: dict[str, list] = {}
            for s in summary_symbols:
                canon = _resolve_canon(s.name) or s.name
                extra = {a for a in {s.name.lower()} if a != canon.lower()}
                names[canon] = {"aliases": sorted(extra)}
                if symbol_library is not None and canon not in tmpls:
                    crops = symbol_library.templates_for(canon)
                    if crops:
                        tmpls[canon] = crops[:1]
            try:
                n = consultant_library.observe(
                    consultant.consultant_id, consultant.consultant_name, names, tmpls)
                logger.info("Consultant library | associated %d symbol(s) with %r",
                            n, consultant.consultant_id)
            except Exception as exc:
                logger.warning("Consultant association skipped: %s", exc)

        # Phase-6 continuous learning — record every detection into the template
        # quality stats (global + consultant). Sidecar-only writes; the response
        # JSON is never touched, so existing benchmarks stay byte-identical.
        if symbol_library is not None:
            try:
                from app.services import template_optimizer as _opt
                for s in summary_symbols:
                    canon = _resolve_canon(s.name) or s.name
                    _opt.record_detection(
                        symbol_library, canon, float(s.confidence or 0.0),
                        consultant_lib=consultant_library,
                        consultant_id=consultant.consultant_id if consultant else None,
                    )
            except Exception as exc:
                logger.warning("Template optimizer (detection) skipped: %s", exc)

        logger.info(
            "output categories (self-learning) | known=%d unknown=%d rejected=%d "
            "| BOQ prices verified-only (%d class(es))",
            len(known_symbols), len(unknown_symbols), len(rejected_symbols),
            len(boq_counts),
        )

    # --- Stage 6: BOQ + estimate ---------------------------------------- #
    logger.info(
        "Stage 7 - BOQ: start (t+%.1f ms)",
        (time.perf_counter() - started) * 1000,
    )
    _t = time.perf_counter()
    boq, boq_warnings = build_boq(
        boq_counts, tables.wire_sizes, tables.circuits, tables.equipment
    )
    warnings.extend(boq_warnings)
    estimate = build_estimate(boq)
    logger.info(
        "Stage 7 - BOQ: done in %.1f ms (t+%.1f ms)",
        (time.perf_counter() - _t) * 1000,
        (time.perf_counter() - started) * 1000,
    )

    # --- assemble result ------------------------------------------------- #
    # Aggregate raw detections into one entry per symbol type for the public
    # response. The raw ``detections`` list is retained above for counting /
    # BOQ and written to debug below — it is never returned in full.
    logger.info(
        "Stage 8 - Response: start (t+%.1f ms)",
        (time.perf_counter() - started) * 1000,
    )
    _t = time.perf_counter()
    review_summary = schemas.ReviewSummary(
        feedback_applied=bool(feedback_report.get("applied")),
        raw_candidates=raw_candidate_count,
        validated_detections=validated_count,
        final_detections=len(detections),
        cross_identity_suppressed=len(cross_identity_suppressed),
        document_scope=(doc_scope.classification if doc_scope is not None
                        else "not_assessed"),
        electrical_supply_allowed=bool(
            _supply_meta.get("electrical_supply_allowed", True)),
        scope_block_reason=_supply_meta.get("scope_block_reason", ""),
        region_gate_applied=bool(region_report.get("applied")),
        region_rejected=len(region_rejected),
        region_uncertain=len(region_uncertain),
        rejected_count=int(feedback_report.get("suppressed", 0) or 0),
        rejected_by_reason=dict(feedback_report.get("suppressed_by_reason") or {}),
        renamed_classes=dict(feedback_report.get("renamed_classes") or {}),
        human_verified_detections=int(
            feedback_report.get("human_verified_detections", 0) or 0),
        positive_exemplars=feedback_snapshot.counts()["positive_exemplars"],
        negative_exemplars=feedback_snapshot.counts()["negative_exemplars"],
        memory_revision=feedback_snapshot.revision,
    )
    result = AnalysisResult(
        project_name=document.project_name,
        pages=document.page_count,
        run_id=run_id,
        document_fingerprint=doc_fingerprint,
        symbol_counts=symbol_counts,
        # Evidence Fusion Engine (self-learning only): confidence derived from
        # corroborating evidence. OFF ⇒ mean confidence, no evidence field →
        # byte-identical to the fixed pipeline.
        symbols=summary_symbols,
        known_symbols=known_symbols,
        unknown_symbols=unknown_symbols,
        rejected_symbols=rejected_symbols,
        needs_review=needs_review,
        review=review_summary,
        panel_schedules=tables.panel_schedules,
        equipment=tables.equipment,
        wire_sizes=tables.wire_sizes,
        circuits=tables.circuits,
        boq=boq,
        estimate=estimate,
        warnings=warnings,
        processing_time=round(time.perf_counter() - started, 3),
        pipeline_status=pipeline_status,
    )

    debug.json("vision.json", {"calls": vision.calls, "log": vision.log})
    # Raw per-symbol detections are kept for debug/internal use only.
    debug.json("detections.json", [d.model_dump() for d in detections])
    debug.json("final.json", result.model_dump())

    # Phase-6.5 Decision Trace (debug-only, additive). Runs AFTER the result is
    # assembled, reads the data + debug artifacts already produced, and writes
    # only into debug/<run_id>/. It cannot affect ``result`` (already built) — so
    # the response, BOQ and every benchmark stay byte-identical. Fully guarded.
    if settings.save_debug:
        try:
            from app.services import debug_lifecycle

            debug_lifecycle.build_lifecycle(
                run_id=run_id, detections=detections, needs_review=needs_review,
                summary_symbols=summary_symbols, known_symbols=known_symbols,
                unknown_symbols=unknown_symbols, rejected_symbols=rejected_symbols,
                document=document, settings=settings,
                # Decision Trace uses the SAME detection identity + learning
                # labels as the response, and additionally shows the detections
                # human feedback suppressed (requirement 7 / 9: one detection
                # list, with the rejected ones visible only in the audit view).
                detection_ids=outcome.ids if outcome is not None else None,
                learning_status=outcome.learning_status if outcome is not None else None,
                suppressed=outcome.suppressed if outcome is not None else None,
                doc_fingerprint=doc_fingerprint,
            )
        except Exception as exc:
            logger.warning("Decision Trace build skipped: %s", exc)

    logger.info(
        "Stage 8 - Response: done in %.1f ms (t+%.1f ms)",
        (time.perf_counter() - _t) * 1000,
        (time.perf_counter() - started) * 1000,
    )
    return result
