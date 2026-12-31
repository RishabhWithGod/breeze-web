"""REST review API (Phase 3) — operator lifecycle actions on the persistent
symbol library, replacing the ``app.services.symbol_review`` CLI.

Endpoints
    POST   /api/review/approve            candidate → verified (+ save payload)
    POST   /api/review/reject             → rejected (never auto-approved again)
    POST   /api/review/rename             rename canonical, keep old as alias
    POST   /api/review/merge              fold one symbol into another
    GET    /api/review/pending            candidates awaiting review
    GET    /api/review/library            the whole library
    DELETE /api/review/library/{symbol}   remove a symbol

Phase A — interactive crop correction (all additive; the endpoints above keep
their exact request/response contract):
    GET    /api/review/page-info/{run}    is a page source available, and its size
    GET    /api/review/page/{run}/{page}  the rendered source page (crop editor bg)
    GET    /api/review/corrections/{run}  every human crop correction in a run
    POST   /api/review/crop               save a corrected crop (+ optional
                                          rename / approve in the same call)
    POST   /api/review/crop/restore       undo a crop correction
    POST   /api/review/rename-approve     rename and approve in one action
    POST   /api/review/bulk-approve       approve many items in one call
    POST   /api/review/undo               revert the last lifecycle action

Every endpoint operates on the configured ``symbol_library_dir``. None of them
run during analysis — they only edit the store — so the detection pipeline is
untouched and nothing here depends on ``self_learning``.
"""
from __future__ import annotations

import base64
import json
import logging

from fastapi import APIRouter, HTTPException
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

from app.config import get_settings
from app.services import review_crop
from app.services.consultant_library import ConsultantLibrary
from app.services.feedback_memory import FeedbackMemory
from app.services.symbol_library import SymbolLibrary, _now

try:
    import cv2
    import numpy as np
except Exception:  # pragma: no cover
    cv2 = None
    np = None

logger = logging.getLogger(__name__)
router = APIRouter()


def _library() -> SymbolLibrary:
    """A fresh handle to the configured library (cheap; honours a test override
    of SYMBOL_LIBRARY_DIR without any cached root)."""
    return SymbolLibrary(get_settings().symbol_library_dir)


def _consultant_library() -> ConsultantLibrary:
    return ConsultantLibrary(get_settings().consultant_library_dir)


def _memory() -> FeedbackMemory:
    """The cross-run human-feedback memory (a subdirectory of the symbol library,
    so it is one learning store and one test override)."""
    return FeedbackMemory(get_settings().symbol_library_dir)


# =========================================================================== #
# Cross-run memory write-through
# =========================================================================== #
# Every review action already wrote two things: the library record (what the
# SYMBOL is) and the run's decisions.json (what a human said about one DETECTION,
# scoped to that run). The second was a dead end — nothing read it again, which is
# exactly why feedback never reached the next analysis. These helpers add the
# missing third write: the same decision, recorded GLOBALLY against the document
# and the crop, where the next run's finalisation stage reads it.
#
# All of it is best-effort. A failure to remember must never fail the library
# action that already succeeded.
def _run_meta(run_id: str | None) -> dict:
    """The analysed document's fingerprint + the trace/JSON detection identity for
    a run, read from the artefacts the run already wrote. Positional memory needs
    the fingerprint (so a decision applies to the same DRAWING, not the same run);
    an absent fingerprint simply means only visual + rename memory will apply."""
    out: dict = {"doc_fingerprint": "", "pages": {}}
    if not run_id:
        return out
    try:
        d = review_crop.run_dir(run_id)
    except ValueError:
        return out
    for name in ("lifecycle.json", "final.json"):
        try:
            data = json.loads((d / name).read_text())
        except Exception:
            continue
        fp = data.get("document_fingerprint")
        if fp:
            out["doc_fingerprint"] = str(fp)
            break
    if not out["doc_fingerprint"]:
        # Fall back to hashing the retained source PDF — same function the
        # pipeline uses, so the value matches byte for byte.
        from app.services.feedback_memory import document_fingerprint
        pdf = review_crop.source_pdf(run_id)
        if pdf is not None:
            out["doc_fingerprint"] = document_fingerprint(pdf)
    return out


def _trace_record(run_id: str | None, crop_id: str | None) -> dict | None:
    """The run's own record for a ``crop_id``, so a decision can be stored with the
    real page + bbox the detector produced instead of asking the client to send
    them.

    ``final.json`` is consulted FIRST because it is the authoritative output and is
    written before the Decision Trace: the trace is the last artefact of a run, so
    resolving only through it left a window in which a detection could be actioned
    (its id was already being served) but its geometry could not be found — the
    decision was then recorded without a crop, and negative memory silently lost
    its visual half. ``lifecycle.json`` remains the fallback, since it also carries
    records that never reach the response (rejected legend rows, vector funnel
    totals). Both are normalised to the trace record shape.
    """
    if not run_id or not crop_id:
        return None
    try:
        d = review_crop.run_dir(run_id)
    except ValueError:
        return None
    try:
        final = json.loads((d / "final.json").read_text())
        for sym in final.get("symbols", []) or []:
            for det in sym.get("detections", []) or []:
                if det.get("id") == crop_id:
                    return {"candidate_name": sym.get("name", ""),
                            "detection_id": det.get("id"),
                            "page": det.get("page"),
                            "bounding_box": det.get("bbox"),
                            "confidence": det.get("confidence"),
                            "detection_source": (det.get("source") or [None])[0]}
    except Exception:
        pass
    try:
        data = json.loads((d / "lifecycle.json").read_text())
    except Exception:
        return None
    for rec in data.get("crops", []) or []:
        if rec.get("crop_id") == crop_id or rec.get("detection_id") == crop_id:
            return rec
    return None


def _remember(req, *, status: str, canonical: str, learning: bool = False,
              human_verified: bool = False, reason: str = "",
              crop: object = None, exemplar: str = "") -> dict | None:
    """Persist one detection decision into the cross-run memory."""
    run_id = getattr(req, "run_id", None)
    crop_id = getattr(req, "crop_id", None)
    meta = _run_meta(run_id)
    trace = _trace_record(run_id, crop_id)
    page = getattr(req, "page", None)
    bbox = getattr(req, "bbox", None)
    if bbox is not None and hasattr(bbox, "model_dump"):
        bbox = bbox.model_dump()
    if trace is not None:
        page = page if page is not None else trace.get("page")
        bbox = bbox or trace.get("bounding_box")
    # Prefer the record's own detection id: it is the identity the response and the
    # viewer use, so a decision keyed by it is found again next run.
    #
    # A ``det_``-prefixed id is only trusted once it RESOLVES to a detection of this
    # run. An id the run does not contain (a stale card, a mangled client request)
    # would otherwise be written straight into the permanent store as a decision
    # about a detection that does not exist — junk that can never match anything and
    # can never be cleaned up by an undo, because no card addresses it.
    from app.services.feedback_memory import detection_key
    key = None
    if isinstance(crop_id, str) and crop_id.startswith("det_") and trace is not None:
        key = crop_id[len("det_"):]
    elif bbox and page is not None:
        key = detection_key(canonical, page, bbox)
    if not key:
        logger.info("feedback memory | no positional key for %r (crop_id=%r "
                    "resolved=%s) — decision recorded per-run only",
                    canonical, crop_id, trace is not None)
        return None
    try:
        return _memory().record_decision(
            meta["doc_fingerprint"], key or "", status=status, canonical=canonical,
            run_id=run_id or "", page=page, bbox=bbox,
            actor=getattr(req, "actor", "human"), reason=reason,
            learning=learning, human_verified=human_verified, exemplar_id=exemplar)
    except Exception as exc:
        logger.warning("feedback memory (decision) skipped: %s", exc)
        return None


def _remember_exemplar(req, kind: str, canonical: str, *, image_id: str | None,
                       reason: str = "", human_verified: bool = True,
                       library_templates: list[str] | None = None,
                       original_name: str = "") -> dict | None:
    """Persist the CROP behind a decision as a reusable positive/negative
    exemplar. The crop comes from the run's review store — the same image the
    approve path already promotes into the library — so positive learning has one
    source of truth and negative learning finally has one at all."""
    run_id = getattr(req, "run_id", None)
    crops = _load_run_crop(run_id, image_id)
    meta = _run_meta(run_id)
    trace = _trace_record(run_id, getattr(req, "crop_id", None))
    corr = review_crop.correction_for(run_id, image_id) or {}
    page = corr.get("page") or (trace or {}).get("page")
    bbox = corr.get("bbox") or (trace or {}).get("bounding_box")
    det_id = getattr(req, "crop_id", "") or (trace or {}).get("detection_id", "")
    # An exemplar is only useful for VISUAL matching if it has pixels, and most
    # rejections arrive with a crop_id alone (the operator clicked Reject on a card
    # or a box in the viewer — they never opened the crop editor). Cut the image at
    # the detector's own box in that case, so negative memory actually learns
    # something instead of degrading to positional memory only.
    if not crops and page is not None and bbox:
        cut = review_crop.crop_pixels(run_id or "", int(page), dict(bbox))
        if cut is not None:
            crops = [cut]
    if not crops and (page is None or not bbox):
        # Neither pixels nor geometry: there is nothing to learn from, and writing a
        # metadata-only exemplar would put a permanent record in the store that no
        # matcher can ever use and no undo can ever find.
        logger.info("feedback memory | no crop and no geometry for %r — %s exemplar "
                    "not recorded", canonical, kind)
        return None
    try:
        mem = _memory()
        if kind == "negative":
            return mem.record_negative(
                canonical, crops[0] if crops else None, run_id=run_id or "",
                page=page, bbox=bbox, doc_fingerprint=meta["doc_fingerprint"],
                detection_id=str(det_id or ""), actor=getattr(req, "actor", "human"),
                reason=reason, original_name=original_name)
        return mem.record_positive(
            canonical, crops[0] if crops else None, run_id=run_id or "",
            page=page, bbox=bbox, doc_fingerprint=meta["doc_fingerprint"],
            detection_id=str(det_id or ""), actor=getattr(req, "actor", "human"),
            human_verified=human_verified, library_templates=library_templates,
            original_name=original_name)
    except Exception as exc:
        logger.warning("feedback memory (%s exemplar) skipped: %s", kind, exc)
        return None


def _load_run_crop(run_id: str | None, image_id: str | None) -> list:
    """The saved run crop as a one-item grayscale list, or ``[]``. Lets review
    actions on a not-yet-in-library discovery still carry its actual crop."""
    if not run_id or not image_id or cv2 is None or np is None:
        return []
    p = _review_crop_path(run_id, image_id)
    if p is None:
        return []
    img = cv2.imread(str(p), cv2.IMREAD_GRAYSCALE)
    return [img] if img is not None and getattr(img, "size", 0) else []


def _materialize(lib: SymbolLibrary, name: str, run_id: str | None,
                 image_id: str | None) -> None:
    """Ensure ``name`` exists in the library so rename/reject/merge can act on a
    freshly-discovered symbol that was never in the library. Creates it as a
    CANDIDATE with its actual run crop (no status change — approve does that)."""
    if lib.get_symbol(name) is not None:
        return
    lib.save_symbol(name, templates=_load_run_crop(run_id, image_id) or None,
                    status="candidate")


def _decode_templates(items: list[str] | None) -> list:
    """Decode base64-encoded PNG/JPEG template crops to grayscale arrays.
    Malformed entries are skipped rather than failing the request; returns ``[]``
    when there is nothing to decode or OpenCV is unavailable."""
    if not items or cv2 is None or np is None:
        return []
    out = []
    for s in items:
        try:
            raw = base64.b64decode(s, validate=True)
            img = cv2.imdecode(np.frombuffer(raw, dtype=np.uint8), cv2.IMREAD_GRAYSCALE)
        except Exception:
            img = None
        if img is not None and getattr(img, "size", 0):
            out.append(img)
    return out


# --- request models -------------------------------------------------------- #
class ApproveRequest(BaseModel):
    canonical: str = Field(..., description="Canonical symbol name to approve")
    actor: str = "human"
    aliases: list[str] | None = None
    features: dict | None = None
    templates: list[str] | None = Field(
        default=None, description="Optional base64-encoded PNG template crops to store",
    )
    # Phase 5 — optional explicit consultant target. When omitted, the approval
    # mirrors to every consultant whose store already contains the symbol.
    consultant_id: str | None = None
    consultant_name: str | None = None
    # The run + crop being approved. When given (and no base64 templates), the
    # ACTUAL detected crop saved in the run is copied into the library on
    # approval — this is the ONLY point a review crop enters the library.
    run_id: str | None = None
    image_id: str | None = None
    crop_id: str | None = None
    # Phase A — mark the crop stored by this approval as human-corrected ground
    # truth (top priority in template optimization). Left as None it is DERIVED
    # from the run's correction manifest, so the UI never has to assert it and an
    # old client keeps behaving exactly as before.
    human_verified: bool | None = None


class RejectRequest(BaseModel):
    canonical: str
    actor: str = "human"
    run_id: str | None = None
    image_id: str | None = None
    # Which crop of the run this decision is about (Decision Trace keys by
    # crop_id, Human Review by image_id). Recording purposes only.
    crop_id: str | None = None
    # "class"  — the SYMBOL is wrong: status → rejected (the original behaviour,
    #            and still the default so no existing caller changes).
    # "sample" — THIS detection is wrong: recorded against the crop alone. The
    #            symbol's status and its stored templates are left untouched, so
    #            one bad detection can never suppress the class's BOQ quantity.
    scope: str = Field(default="class", pattern="^(class|sample)$")
    reason: str = ""


class RenameRequest(BaseModel):
    source: str
    target: str
    actor: str = "human"
    run_id: str | None = None
    image_id: str | None = None
    crop_id: str | None = None


class MergeRequest(BaseModel):
    source: str
    target: str
    actor: str = "human"
    run_id: str | None = None
    image_id: str | None = None


# --- Phase A request models (additive) -------------------------------------- #
class BBoxModel(BaseModel):
    """A corrected detection box in PAGE-RASTER PIXELS at ``render_dpi`` — the
    same coordinate space the pipeline stores detection bboxes in, so a review or
    Decision-Trace bbox can seed the editor unchanged."""
    x: float
    y: float
    w: float
    h: float


class CropSaveRequest(BaseModel):
    run_id: str
    page: int = Field(..., ge=1)
    bbox: BBoxModel
    # Overwrite this run crop (the review card's image) when given; otherwise a
    # new ``corrected_<n>.png`` is created — which is how a Decision-Trace record
    # with no review crop of its own gets one.
    image_id: str | None = None
    crop_id: str | None = None
    canonical: str = ""
    actor: str = "human"
    source: str = "review"          # "review" | "trace" — provenance only
    # One-shot operator flow: save the crop and immediately rename/approve with
    # it, so a correction never needs three round-trips.
    approve: bool = False
    rename_to: str | None = None
    consultant_id: str | None = None
    consultant_name: str | None = None
    # False when the box was NOT drawn by a person — the Decision-Trace
    # quick-approve materialises a crop from the DETECTOR's own box, and that
    # must not be promoted as human-corrected ground truth.
    human_verified: bool = True


class CropRestoreRequest(BaseModel):
    run_id: str
    image_id: str


class CropAdoptRequest(BaseModel):
    """Promote a crop the run already wrote (e.g. ``lifecycle/crop_0001.png``)
    into the review crop store, so a Decision-Trace record can be approved or
    learned from without re-rendering the source page."""
    run_id: str
    image_path: str
    canonical: str = ""
    crop_id: str | None = None
    image_id: str | None = None      # filled in with the adopted crop's id
    actor: str = "human"


class RenameApproveRequest(BaseModel):
    """Rename a symbol and approve the result in one action."""
    source: str
    target: str
    actor: str = "human"
    run_id: str | None = None
    image_id: str | None = None
    crop_id: str | None = None
    consultant_id: str | None = None
    consultant_name: str | None = None
    human_verified: bool | None = None


class LearnRequest(BaseModel):
    """"Use for learning" — promote one crop to human-corrected ground truth in
    the EXISTING template-quality store."""
    canonical: str
    actor: str = "human"
    run_id: str
    image_id: str | None = None
    crop_id: str | None = None
    # When the crop does not exist yet (a Decision-Trace record that was never
    # saved as a review crop) it is obtained first: by adopting the run artefact
    # the trace already shows (``image_path``, no source PDF needed), or failing
    # that by cutting ``bbox`` out of ``page``.
    image_path: str | None = None
    page: int | None = None
    bbox: BBoxModel | None = None
    consultant_id: str | None = None
    consultant_name: str | None = None


class BulkApproveRequest(BaseModel):
    """Approve many review items in one call. Each item is processed
    independently — one failure never aborts the rest."""
    items: list[ApproveRequest] = Field(default_factory=list)
    actor: str = "human"


class UndoRequest(BaseModel):
    canonical: str
    actor: str = "human"
    # When given, the crop's recorded decision is cleared too, so the card it
    # came from returns to its undecided state.
    run_id: str | None = None
    image_id: str | None = None
    crop_id: str | None = None


# --- endpoints -------------------------------------------------------------- #
@router.post("/review/approve")
def approve(req: ApproveRequest) -> dict:
    """Approve a symbol (candidate → verified). Any supplied aliases / features /
    templates are persisted first, so approval commits the full record; a
    verified symbol is thereafter classified as Known and skips Needs Review."""
    return _approve(req)


def _decision_key(req) -> str | None:
    """Which crop a decision is recorded against: the Decision Trace keys by
    ``crop_id``, Human Review by ``image_id``."""
    return getattr(req, "crop_id", None) or review_crop.safe_image_id(
        getattr(req, "image_id", None))


def _record(req, **fields) -> dict | None:
    """Persist one crop's decision, best-effort. A failure here must never fail
    the library action that already succeeded."""
    key = _decision_key(req)
    if not getattr(req, "run_id", None) or not key:
        return None
    try:
        return review_crop.record_decision(req.run_id, key, actor=req.actor, **fields)
    except Exception as exc:
        logger.warning("decision record skipped (%s): %s", key, exc)
        return None


def _clear_decision(req) -> dict | None:
    """Drop a crop's recorded decision (an undo returns the card to undecided), and
    with it the cross-run positional memory. Returns what the memory cleared."""
    key = _decision_key(req)
    if not getattr(req, "run_id", None) or not key:
        return None
    try:
        review_crop.clear_decision(req.run_id, key)
    except Exception as exc:
        logger.warning("decision clear skipped (%s): %s", key, exc)
    return _forget_memory(req)


def _forget_memory(req) -> dict | None:
    """Undo in the CROSS-RUN memory too — otherwise an undone rejection would keep
    suppressing the detection on every future run, which is the worst possible
    failure mode for an "undo". Drops the positional decision and, with it, the
    exemplar that decision created."""
    from app.services.feedback_memory import detection_key

    run_id = getattr(req, "run_id", None)
    crop_id = getattr(req, "crop_id", None)
    meta = _run_meta(run_id)
    if not meta["doc_fingerprint"]:
        return None
    trace = _trace_record(run_id, crop_id)
    mem = _memory()
    # A decision's key encodes the CLASS name, and a rename re-keys stored decisions
    # to the new canonical — while the card still addresses the detection by the id
    # it was rendered with (the old name). So try every name this detection has been
    # known by, or an undo after a rename would silently leave the decision in place
    # and keep affecting every future run.
    keys: list[str] = []
    if isinstance(crop_id, str) and crop_id.startswith("det_"):
        keys.append(crop_id[len("det_"):])
    if trace and trace.get("page") is not None and trace.get("bounding_box"):
        page, bbox = trace["page"], trace["bounding_box"]
        snap = mem.load()
        for nm in {trace.get("candidate_name", ""), getattr(req, "canonical", ""),
                   snap.canonical(trace.get("candidate_name", "")),
                   snap.canonical(getattr(req, "canonical", ""))}:
            if nm:
                k = detection_key(nm, page, bbox)
                if k not in keys:
                    keys.append(k)
    if not keys:
        return None
    try:
        for k in keys:
            if mem.clear_decision(meta["doc_fingerprint"], k):
                return {"cleared": True, "key": k, "tried": keys}
        return {"cleared": False, "key": keys[0], "tried": keys}
    except Exception as exc:
        logger.warning("feedback memory (undo) skipped: %s", exc)
        return None


def _approve(req: ApproveRequest) -> dict:
    """The approval itself, callable from the other Phase-A endpoints (crop,
    rename-approve, bulk-approve, learn) so there is exactly ONE approval code
    path."""
    lib = _library()
    # Copy the ACTUAL run crop into the library on approval (only when no explicit
    # base64 template was supplied). This is the single point where a review crop
    # is promoted from the run into symbol_library/consultant_library.
    crops = _decode_templates(req.templates) or _load_run_crop(req.run_id, req.image_id)
    exists = lib.get_symbol(req.canonical) is not None
    # A crop identical to one already stored is not written again — otherwise the
    # rename→approve flow (which materialises the symbol WITH its crop, then
    # approves with the same crop) would stack a duplicate on every correction.
    crops, matched_files = _split_new_crops(lib, req.canonical, crops)
    has_payload = bool(req.aliases) or req.features is not None or bool(crops)
    human = _is_human_verified(req)
    # Duplicate-approval guard: re-approving an already-verified symbol is a
    # no-op rather than another round of optimizer counters, so a double-click
    # (or a re-sent bulk batch) is safe. It only short-circuits when the call
    # would genuinely change nothing — no new crop/aliases/features to store, and
    # no crop to newly promote to human-corrected.
    already = (lib.get_symbol(req.canonical) or {}).get("status") in ("verified", "production")
    if exists and already and not has_payload and not (human and matched_files):
        logger.info("review API | %r already approved — class-level no-op, but the "
                    "DETECTION decision is still remembered", req.canonical)
        rec = _record(req, symbol=req.canonical, status="approved", scope="class")
        # The short-circuit is about not re-running the optimizer's CLASS counters.
        # It must NOT skip the cross-run memory: what a human said about THIS
        # detection is new information every time, and most real classes are already
        # at verified/production status — so skipping it here meant approving a
        # detection recorded nothing at all and the next run learned nothing.
        # (Found by the QA sprint: approve -> re-run showed zero effect.)
        exemplar = _remember_exemplar(
            req, "positive", req.canonical, image_id=req.image_id,
            human_verified=bool(human))
        memory = _remember(req, status="approved", canonical=req.canonical,
                           human_verified=bool(human),
                           exemplar=str((exemplar or {}).get("id") or ""))
        return {"status": "already_approved", "symbol": lib.get_symbol(req.canonical),
                "human_verified": bool(rec and rec.get("human_verified")),
                "templates_added": [], "human_verified_templates": 0,
                "decision": rec, "memory": memory, "exemplar": exemplar}
    # Phase A — which crop files this approval adds, so ONLY those can be flagged
    # human-corrected (the symbol's older, machine-derived crops keep their own
    # stats). Captured around the write below.
    before = {p.name for p in lib.template_paths(req.canonical)}
    if has_payload and exists:
        lib.update_symbol(req.canonical, aliases=req.aliases,
                          features=req.features, templates=crops or None)
    elif has_payload:  # create-on-approve
        lib.save_symbol(req.canonical, aliases=req.aliases,
                       features=req.features, templates=crops or None, status="verified")
    elif not exists:
        raise HTTPException(404, f"Unknown symbol: {req.canonical!r}")
    if not lib.approve(req.canonical, actor=req.actor):
        raise HTTPException(404, f"Unknown symbol: {req.canonical!r}")
    new_files = sorted(
        ({p.name for p in lib.template_paths(req.canonical)} - before)
        | set(matched_files))
    logger.info("review API | approved %r (actor=%s)", req.canonical, req.actor)
    targets, mirrored = _mirror_approval(lib, req)
    # FEATURE 3 — an approval raises the symbol's template quality (global + the
    # mirrored consultants). Best-effort; never fails the approval.
    try:
        from app.services import template_optimizer as _opt
        _opt.record_review(lib, req.canonical, approved=True,
                           consultant_targets=targets, consultant_lib=_consultant_library())
    except Exception as exc:
        logger.warning("optimizer (approve) skipped: %s", exc)
    # Phase A — a crop the operator drew or corrected is ground truth: promote it
    # to the top of the SAME template-quality ranking the matcher already uses.
    # ``human`` was derived above from the run's correction manifest unless the
    # caller asserted it explicitly.
    marked = 0
    if human and (new_files or mirrored):
        try:
            from app.services import template_optimizer as _opt
            marked = _opt.record_human_verified(
                lib, req.canonical, new_files, mirrored, _consultant_library())
        except Exception as exc:
            logger.warning("optimizer (human_verified) skipped: %s", exc)
    rec = _record(req, symbol=req.canonical, status="approved", scope="class",
                  human_verified=bool(human))
    # Cross-run memory: the approved crop becomes a reusable POSITIVE exemplar and
    # this detection is remembered as approved for the document it came from, so
    # the next run reinforces it instead of re-deriving it from nothing.
    exemplar = _remember_exemplar(
        req, "positive", req.canonical, image_id=req.image_id,
        human_verified=bool(human), library_templates=new_files)
    memory = _remember(req, status="approved", canonical=req.canonical,
                       human_verified=bool(human),
                       exemplar=str((exemplar or {}).get("id") or ""))
    return {"status": "approved", "symbol": lib.get_symbol(req.canonical),
            "human_verified": bool(human), "templates_added": new_files,
            "human_verified_templates": marked, "decision": rec,
            "memory": memory, "exemplar": exemplar}


def _split_new_crops(lib: SymbolLibrary, canonical: str, crops: list) -> tuple[list, list[str]]:
    """Split ``crops`` into (crops that must be written, filenames of stored crops
    they duplicate). Byte-identical crops are recognised so a repeated approval —
    or the materialise-then-approve rename flow — never stacks the same image
    twice, while the matching stored file is still returned so it can be flagged
    human-corrected."""
    if not crops or cv2 is None or np is None:
        return crops, []
    stored: list[tuple[str, "np.ndarray"]] = []
    for p in lib.template_paths(canonical):
        try:
            img = cv2.imread(str(p), cv2.IMREAD_GRAYSCALE)
        except Exception:
            img = None
        if img is not None and getattr(img, "size", 0):
            stored.append((p.name, img))
    to_write, matched = [], []
    for c in crops:
        hit = next((nm for nm, img in stored
                    if img.shape == c.shape and np.array_equal(img, c)), None)
        if hit:
            matched.append(hit)
        else:
            to_write.append(c)
    return to_write, matched


def _is_human_verified(req: ApproveRequest) -> bool:
    """Whether this approval commits a human-corrected crop. An explicit flag on
    the request wins; otherwise the run's correction manifest decides, so the
    truth comes from what was actually saved rather than from the client."""
    if req.human_verified is not None:
        return bool(req.human_verified)
    rec = review_crop.correction_for(req.run_id, req.image_id)
    return bool(rec and rec.get("human_verified"))


def _mirror_approval(
    lib: SymbolLibrary, req: ApproveRequest,
) -> tuple[list[tuple[str, str]], dict[str, list[str]]]:
    """Save the approval into the consultant layer too (Phase 5). Targets the
    explicit consultant if given, else every consultant whose store already
    contains the symbol. Templates/aliases/features are copied from the global
    record; templates are copied only once (never re-appended). Returns the
    consultant targets touched and, per consultant, the template files this
    approval added (so Phase A can flag exactly those as human-corrected).
    Best-effort."""
    targets: list[tuple[str, str]] = []
    added: dict[str, list[str]] = {}
    try:
        clib = _consultant_library()
        rec = lib.get_symbol(req.canonical) or {}
        gcrops = lib.templates_for(req.canonical)
        targets = ([(req.consultant_id, req.consultant_name or req.consultant_id)]
                   if req.consultant_id
                   else clib.consultants_with_symbol(req.canonical))
        for cid, cname in targets:
            existing = clib.get_symbol(cid, req.canonical)
            before = set((existing or {}).get("templates", []))
            tmpls = gcrops if not (existing and existing.get("templates")) else None
            clib.approve(cid, cname, req.canonical, aliases=rec.get("aliases"),
                         features=rec.get("features"), templates=tmpls, actor=req.actor)
            after = set((clib.get_symbol(cid, req.canonical) or {}).get("templates", []))
            added[cid] = sorted(after - before)
        if targets:
            logger.info("review API | mirrored approval of %r to consultant(s): %s",
                        req.canonical, [c for c, _ in targets])
    except Exception as exc:  # never fail the global approval on a mirror error
        logger.warning("consultant mirror (approve) skipped: %s", exc)
    return targets, added


@router.post("/review/reject")
def reject(req: RejectRequest) -> dict:
    """Reject a symbol (``scope="class"``, the default and original behaviour) or
    a single detection of it (``scope="sample"``).

    The class rejection is carried forward by every future analysis (``record``
    never overrides it), so it is never auto-approved — but it also removes the
    whole class from the BOQ. A sample rejection says only "this ONE crop is
    wrong": it touches neither the symbol's status nor its stored templates, so
    the class keeps its quantity.
    """
    return _reject(req)


def _reject_sample(req: RejectRequest, lib: SymbolLibrary) -> dict:
    """Reject ONE detection without class-level consequences.

    Deliberately does NOT call ``lib.reject`` (which would set the symbol's
    status to ``rejected`` — the pipeline then drops the entire class from
    ``boq_counts``), does not materialise the symbol, and does NOT call
    ``template_optimizer.record_review``, whose rejection is applied to EVERY
    template of the symbol. One bad crop must not cost a class its quantity or
    its good templates.
    """
    if not req.run_id or not _decision_key(req):
        raise HTTPException(
            400, "A sample rejection needs run_id plus crop_id or image_id — "
                 "it is recorded against one specific crop.")
    # ``learning`` is deliberately NOT written here. Rejecting one detection must
    # not retract a template already promoted for learning (that would remove a
    # valid template over a single bad crop) — so the flag keeps whatever it had,
    # and undo is the way to reverse a learning commit.
    rec = _record(req, symbol=req.canonical, status="rejected", scope="sample",
                  reason=req.reason or "")
    # Cross-run NEGATIVE memory — the part that was missing entirely. The crop
    # becomes a negative exemplar and the location is remembered against the
    # document, so the next run suppresses THIS detection (and visually identical
    # ones) while the class keeps its status, its templates and its quantity.
    exemplar = _remember_exemplar(
        req, "negative", req.canonical, image_id=req.image_id,
        reason=req.reason or "human rejected this detection")
    memory = _remember(req, status="rejected", canonical=req.canonical,
                       reason=req.reason or "",
                       exemplar=str((exemplar or {}).get("id") or ""))
    logger.info("review API | sample-rejected crop %s of %r (actor=%s, reason=%r) "
                "— class status and templates untouched; negative exemplar=%s",
                _decision_key(req), req.canonical, req.actor, req.reason,
                (exemplar or {}).get("id"))
    return {"status": "rejected", "scope": "sample", "decision": rec,
            "canonical": req.canonical,
            # Unchanged on purpose — proof the class was not suppressed.
            "symbol": lib.get_symbol(req.canonical),
            "memory": memory, "exemplar": exemplar}


def _reject(req: RejectRequest) -> dict:
    lib = _library()
    if req.scope == "sample":
        return _reject_sample(req, lib)
    # A discovered symbol may not be in the library yet — materialize it so the
    # rejection is recorded (and never auto-approved thereafter).
    _materialize(lib, req.canonical, req.run_id, req.image_id)
    if not lib.reject(req.canonical, actor=req.actor):
        raise HTTPException(404, f"Unknown symbol: {req.canonical!r}")
    logger.info("review API | rejected %r (actor=%s)", req.canonical, req.actor)
    targets: list[tuple[str, str]] = []
    try:  # mirror rejection into every consultant that has the symbol (Phase 5)
        clib = _consultant_library()
        targets = clib.consultants_with_symbol(req.canonical)
        for cid, cname in targets:
            clib.reject(cid, cname, req.canonical, actor=req.actor)
    except Exception as exc:
        logger.warning("consultant mirror (reject) skipped: %s", exc)
    # FEATURE 3 — a rejection lowers the symbol's template quality.
    try:
        from app.services import template_optimizer as _opt
        _opt.record_review(lib, req.canonical, approved=False,
                           consultant_targets=targets, consultant_lib=_consultant_library())
    except Exception as exc:
        logger.warning("optimizer (reject) skipped: %s", exc)
    if req.reason:  # keep the operator's reason in the symbol's own audit trail
        try:
            lib._append_history(lib._sym_dir(req.canonical) / "history" / "events.jsonl",
                                {"ts": _now(), "action": "reject_reason",
                                 "actor": req.actor, "reason": req.reason})
        except Exception as exc:
            logger.warning("reject reason not recorded: %s", exc)
    rec = _record(req, symbol=req.canonical, status="rejected", scope="class",
                  reason=req.reason or "")
    return {"status": "rejected", "scope": "class",
            "symbol": lib.get_symbol(req.canonical), "decision": rec}


@router.post("/review/rename")
def rename(req: RenameRequest) -> dict:
    """Rename a symbol's canonical; the old name is kept as an alias and all
    templates / features move with it. If the target already exists this folds
    into it (a merge)."""
    return _rename(req)


def _rename(req: RenameRequest) -> dict:
    if not req.target.strip():
        raise HTTPException(400, "target must be a non-empty name")
    lib = _library()
    # A Needs-Review symbol is usually a fresh discovery NOT yet in the library —
    # materialize it (with its actual run crop) so the rename actually applies.
    _materialize(lib, req.source, req.run_id, req.image_id)
    if not lib.rename(req.source, req.target, actor=req.actor):
        raise HTTPException(404, f"Unknown symbol: {req.source!r}")
    logger.info("review API | renamed %r -> %r (actor=%s)",
                req.source, req.target, req.actor)
    rec = _record(req, symbol=req.target, renamed_from=req.source)
    # Cross-run RENAME memory. ``lib.rename`` moves the library directory and
    # keeps the old name as an alias, but the next analysis re-creates the old
    # canonical from the legend on every run, so the alias alone never made the
    # rename stick. This explicit redirect is what does: it is consulted when a
    # run finalises its detections, so the renamed identity is what gets reported.
    memory = None
    try:
        memory = _memory().record_rename(req.source, req.target, actor=req.actor)
    except Exception as exc:
        logger.warning("feedback memory (rename) skipped: %s", exc)
    return {"status": "renamed", "canonical": req.target,
            "symbol": lib.get_symbol(req.target), "decision": rec,
            "memory": memory, "impact": _rename_impact(req.run_id, req.source)}


def _rename_impact(run_id: str | None, source: str) -> dict:
    """How many detections of THIS run the rename will re-label.

    A rename is class-wide by design, but its blast radius was invisible: renaming
    ``switch`` on one card silently re-labels every switch on the drawing. Real UI
    testing produced exactly that (27 detections collapsed into another class's
    name), so the response now states the count and the operator can undo it
    immediately instead of discovering it on the next analysis."""
    out = {"detections_affected": 0, "class": source, "scope": "class"}
    if not run_id:
        return out
    try:
        final = json.loads((review_crop.run_dir(run_id) / "final.json").read_text())
    except Exception:
        return out
    want = " ".join(str(source or "").split()).lower()
    for sym in final.get("symbols", []) or []:
        if " ".join(str(sym.get("name", "")).split()).lower() == want:
            out["detections_affected"] = int(sym.get("count", 0) or 0)
            break
    return out


@router.post("/review/merge")
def merge(req: MergeRequest) -> dict:
    """Fold ``source`` into ``target``: aliases, templates and metadata are
    merged into the target and the source is removed."""
    lib = _library()
    # Materialize the (possibly not-yet-stored) source so it can be folded in.
    _materialize(lib, req.source, req.run_id, req.image_id)
    if not lib.merge(req.source, req.target, actor=req.actor):
        raise HTTPException(
            404, f"Unknown source/target: {req.source!r} -> {req.target!r}")
    logger.info("review API | merged %r -> %r (actor=%s)",
                req.source, req.target, req.actor)
    return {"status": "merged", "symbol": lib.get_symbol(req.target)}


# =========================================================================== #
# Phase A — interactive crop correction
# =========================================================================== #
@router.get("/review/page-info/{run_id}")
def page_info(run_id: str) -> dict:
    """Whether this run's source page can be rendered for the crop editor, plus
    the page count and each page's raster size. Never 404s: an unavailable source
    is reported as ``available: false`` with a reason, so the UI can fall back to
    correcting inside the already-saved crop."""
    try:
        return review_crop.page_info(run_id)
    except ValueError as exc:
        raise HTTPException(400, str(exc))


@router.get("/review/page/{run_id}/{page}")
def page_image(run_id: str, page: int) -> FileResponse:
    """The rendered source page a detection came from — the crop editor's
    background. Rasterised exactly as the pipeline does it, so a stored detection
    bbox lands on the right pixels."""
    try:
        p = review_crop.page_png(run_id, page)
    except ValueError as exc:
        raise HTTPException(400, str(exc))
    if p is None:
        raise HTTPException(
            404, "No page source for this run — the original PDF is no longer "
                 "available, so the full page cannot be rendered.")
    return FileResponse(str(p), media_type="image/png")


@router.get("/review/corrections/{run_id}")
def corrections(run_id: str) -> dict:
    """Every human crop correction recorded in a run (``{image_id: record}``),
    so the UI can badge corrected cards and offer an undo."""
    try:
        return {"run_id": run_id, "corrections": review_crop.corrections(run_id)}
    except ValueError as exc:
        raise HTTPException(400, str(exc))


@router.get("/review/decisions/{run_id}")
def decisions(run_id: str) -> dict:
    """Every operator decision recorded against an individual crop of the run
    (``{crop_id|image_id: record}``). Decision Trace reads this on load so an
    APPROVED / REJECTED / USED FOR LEARNING state survives a page refresh."""
    try:
        return {"run_id": run_id, "decisions": review_crop.decisions(run_id)}
    except ValueError as exc:
        raise HTTPException(400, str(exc))


@router.post("/review/learn")
def learn(req: LearnRequest) -> dict:
    """"Use for learning" — commit this crop as human-corrected ground truth.

    Contract (option B: **approve + learn**). It is the safer of the two offered
    behaviours because it goes through the SAME ``_approve`` path as every other
    approval, and that path is idempotent: an already-approved symbol is not
    re-counted. Requiring a separate prior approval would instead leave a crop
    that is flagged for learning but whose symbol is still a candidate — and the
    matcher only supplies templates for verified symbols, so that state would
    silently learn nothing.

    Concretely it (1) cuts the crop if it does not exist yet, (2) approves the
    symbol so the matcher is allowed to supply it, (3) stores the crop as a
    template through the existing SymbolLibrary, and (4) marks THAT template
    ``human_verified`` in the existing ``template_stats.json`` sidecar, which is
    the first sort key in ``template_optimizer.order_by_quality`` — so it becomes
    the crop the matcher is handed first. No new learning store is introduced.
    """
    image_id = review_crop.safe_image_id(req.image_id)
    crop_rec = None
    if not image_id and req.image_path:
        # Adopt the crop the run already wrote — no source PDF required, so this
        # works on every run including those analysed before Phase A.
        try:
            crop_rec = review_crop.adopt_crop(
                req.run_id, req.image_path, actor=req.actor, symbol=req.canonical)
        except ValueError as exc:
            raise HTTPException(400, str(exc))
        image_id = crop_rec["image_id"]
    if not image_id:
        if req.bbox is None or req.page is None:
            raise HTTPException(
                400, "Nothing to learn from: this record has no saved crop, no run "
                     "crop artefact and no page/bbox to cut one from.")
        try:
            crop_rec = review_crop.save_crop(
                req.run_id, req.page, req.bbox.model_dump(), actor=req.actor,
                symbol=req.canonical, source="learn", human_verified=True)
        except ValueError as exc:
            raise HTTPException(400, str(exc))
        image_id = crop_rec["image_id"]

    approved = _approve(ApproveRequest(
        canonical=req.canonical, actor=req.actor, run_id=req.run_id,
        image_id=image_id, crop_id=req.crop_id, human_verified=True,
        consultant_id=req.consultant_id, consultant_name=req.consultant_name))

    # An already-approved symbol short-circuits _approve, so promote its stored
    # crop here — "use for learning" must be meaningful on a second click too.
    marked = approved.get("human_verified_templates", 0)
    if not marked:
        lib = _library()
        crops = _load_run_crop(req.run_id, image_id)
        _to_write, matched = _split_new_crops(lib, req.canonical, crops)
        if not matched and crops:                     # crop not stored yet — store it
            before = {p.name for p in lib.template_paths(req.canonical)}
            lib.update_symbol(req.canonical, templates=crops)
            matched = sorted({p.name for p in lib.template_paths(req.canonical)} - before)
        if matched:
            try:
                from app.services import template_optimizer as _opt
                marked = _opt.record_human_verified(lib, req.canonical, matched)
            except Exception as exc:
                logger.warning("optimizer (learn) skipped: %s", exc)

    req.image_id = image_id          # so a freshly cut crop still keys the record
    rec = _record(req, symbol=req.canonical, status="approved", scope="class",
                  learning=True, human_verified=True, image_id=image_id)
    # Cross-run POSITIVE memory. ``_approve`` above already registered the
    # exemplar; this pass re-registers it as explicitly human-verified (a second
    # click on an already-approved symbol must still be meaningful) and captures
    # the before/after so the UI can report what actually changed.
    before = _memory().symbol_stats(req.canonical)
    exemplar = _remember_exemplar(req, "positive", req.canonical,
                                  image_id=image_id, human_verified=True)
    memory = _remember(req, status="approved", canonical=req.canonical,
                       learning=True, human_verified=True,
                       exemplar=str((exemplar or {}).get("id") or ""))
    after = _memory().symbol_stats(req.canonical)
    logger.info("review API | %r used for learning (crop=%s, %d template(s) promoted, "
                "positive exemplars %d -> %d)", req.canonical, image_id, marked,
                before["positive_examples"], after["positive_examples"])
    return {"status": "learning", "symbol": _library().get_symbol(req.canonical),
            "canonical": req.canonical, "image_id": image_id,
            "crop": crop_rec, "approve": approved,
            "human_verified_templates": marked, "learning": True, "decision": rec,
            "memory": memory, "exemplar": exemplar,
            # Requirement 24 — say exactly what changed, in accurate terms. This
            # is TEMPLATE/EXEMPLAR learning, not model training, and the payload
            # is worded that way.
            "learning_update": {
                "symbol": after["canonical"],
                "kind": "exemplar_learning",
                "positive_examples": {"before": before["positive_examples"],
                                      "after": after["positive_examples"],
                                      "delta": after["positive_examples"]
                                      - before["positive_examples"]},
                "negative_examples": {"before": before["negative_examples"],
                                      "after": after["negative_examples"],
                                      "delta": after["negative_examples"]
                                      - before["negative_examples"]},
                "template_quality": {"before": round(before["best_quality"], 4),
                                     "after": round(after["best_quality"], 4)},
                "human_verified_examples": after["human_verified_examples"],
                "library_templates_promoted": marked,
                "effect": ("This exemplar will be supplied to template matching "
                           "on future runs as the highest-priority crop for this "
                           "symbol. No model was trained."),
            }}


@router.post("/review/crop")
def crop(req: CropSaveRequest) -> dict:
    """Save a human-corrected detection box as the run's review crop.

    The corrected crop is written where the pipeline already writes review crops,
    so every existing action (approve / reject / rename) picks it up unchanged —
    that is why this needed no change to the approve contract. With ``approve``
    (and optionally ``rename_to``) the whole correct → rename → approve flow is
    one call, and the resulting library crop is flagged human-verified.
    """
    try:
        rec = review_crop.save_crop(
            req.run_id, req.page, req.bbox.model_dump(), image_id=req.image_id,
            actor=req.actor, symbol=req.rename_to or req.canonical, source=req.source,
            human_verified=req.human_verified)
    except ValueError as exc:
        raise HTTPException(400, str(exc))
    except Exception as exc:  # pragma: no cover - unreadable/corrupt PDF
        raise HTTPException(500, f"Could not render the corrected crop: {exc}")

    out: dict = {"status": "saved", "crop": rec, "image_id": rec["image_id"]}
    canonical = (req.canonical or "").strip()
    if req.rename_to and req.rename_to.strip():
        if not canonical:
            raise HTTPException(400, "canonical is required to rename.")
        out["rename"] = _rename(RenameRequest(
            source=canonical, target=req.rename_to.strip(), actor=req.actor,
            run_id=req.run_id, image_id=rec["image_id"]))
        canonical = req.rename_to.strip()
        out["canonical"] = canonical
    if req.approve:
        if not canonical:
            raise HTTPException(400, "canonical is required to approve.")
        out["approve"] = _approve(ApproveRequest(
            canonical=canonical, actor=req.actor, run_id=req.run_id,
            image_id=rec["image_id"], crop_id=req.crop_id,
            consultant_id=req.consultant_id, consultant_name=req.consultant_name,
            human_verified=req.human_verified))
    # Record the crop itself so the card can show its crop state after a reload,
    # even when nothing was approved.
    req.image_id = rec["image_id"]
    out["decision"] = _record(
        req, symbol=canonical or None, image_id=rec["image_id"],
        cropped=True, human_verified=req.human_verified,
        status="approved" if req.approve else None)
    return out


@router.post("/review/crop/adopt")
def crop_adopt(req: CropAdoptRequest) -> dict:
    """Adopt an existing run crop artefact as this record's review crop.

    Decision Trace records already carry a crop image written during analysis, so
    Approve / Use for Learning need no page re-render — only runs that predate
    the source manifest would otherwise be unusable. The adopted crop is NOT
    marked human-corrected: the box is still the detector's.
    """
    # Reuse the crop this record was already given (explicitly, or from its
    # recorded decision) so re-adopting overwrites it instead of piling up copies.
    prior = review_crop.decision_for(req.run_id, _decision_key(req)) or {}
    target = review_crop.safe_image_id(req.image_id or prior.get("image_id"))
    try:
        out = review_crop.adopt_crop(
            req.run_id, req.image_path, image_id=target, actor=req.actor,
            symbol=req.canonical)
    except ValueError as exc:
        raise HTTPException(400, str(exc))
    req.image_id = out["image_id"]
    out["decision"] = _record(req, symbol=req.canonical or None,
                              image_id=out["image_id"], cropped=True,
                              human_verified=False)
    return {"status": "adopted", **out}


@router.post("/review/crop/restore")
def crop_restore(req: CropRestoreRequest) -> dict:
    """Undo a crop correction — put the pipeline's original crop back and drop
    the human-verified marking for it. Library records already approved with the
    corrected crop are not rewound (use ``/review/undo`` for the lifecycle)."""
    try:
        return {"status": "restored", **review_crop.restore_crop(req.run_id, req.image_id)}
    except ValueError as exc:
        raise HTTPException(400, str(exc))


@router.post("/review/rename-approve")
def rename_approve(req: RenameApproveRequest) -> dict:
    """Rename a symbol and approve it in one action — the common review move,
    where a discovery has the wrong name AND is correct once renamed. Composes
    the existing rename + approve paths; the rename persists as an alias exactly
    as a standalone rename does."""
    target = req.target.strip()
    if not target:
        raise HTTPException(400, "target must be a non-empty name")
    renamed = _rename(RenameRequest(
        source=req.source, target=target, actor=req.actor,
        run_id=req.run_id, image_id=req.image_id))
    approved = _approve(ApproveRequest(
        canonical=target, actor=req.actor, run_id=req.run_id, image_id=req.image_id,
        crop_id=req.crop_id,
        consultant_id=req.consultant_id, consultant_name=req.consultant_name,
        human_verified=req.human_verified))
    rec = _record(req, symbol=target, status="approved", scope="class",
                  renamed_from=req.source,
                  human_verified=approved.get("human_verified"))
    return {"status": "renamed_and_approved", "from": req.source, "to": target,
            "canonical": target, "rename": renamed, "approve": approved,
            "symbol": approved.get("symbol"), "decision": rec}


@router.post("/review/bulk-approve")
def bulk_approve(req: BulkApproveRequest) -> dict:
    """Approve several review items in one call. Each item runs through the SAME
    single approval path; a failing item is reported in ``results`` and never
    aborts the others, so a partial batch still commits what it can."""
    results: list[dict] = []
    ok = 0
    for item in req.items:
        if req.actor and item.actor == "human":
            item = item.model_copy(update={"actor": req.actor})
        try:
            res = _approve(item)
            ok += 1
            results.append({"canonical": item.canonical, "status": "approved",
                            "human_verified": res.get("human_verified", False)})
        except HTTPException as exc:
            results.append({"canonical": item.canonical, "status": "error",
                            "error": exc.detail})
        except Exception as exc:  # pragma: no cover
            results.append({"canonical": item.canonical, "status": "error",
                            "error": str(exc)})
    logger.info("review API | bulk approve: %d/%d succeeded", ok, len(req.items))
    return {"status": "ok", "approved": ok, "total": len(req.items),
            "results": results}


@router.post("/review/undo")
def undo(req: UndoRequest) -> dict:
    """Revert the last lifecycle action on a symbol.

    Reads the symbol's own audit history — the previous status is whatever the
    prior status event recorded (``candidate`` when there is none) — so no extra
    state is kept anywhere. An approve/reject is reverted by status; a rename is
    reverted by renaming back. A merge is destructive to the source record and is
    refused rather than half-undone.
    """
    lib = _library()
    hist = lib.history(req.canonical)
    if not hist:
        # A sample rejection never touches the library, so it has no history —
        # undoing it is just dropping the crop's recorded decision.
        key = _decision_key(req)
        if req.run_id and key and review_crop.decision_for(req.run_id, key):
            review_crop.clear_decision(req.run_id, key)
            return {"status": "undone", "undone_action": "sample_decision",
                    "canonical": req.canonical, "symbol": lib.get_symbol(req.canonical),
                    "memory": _forget_memory(req)}
        raise HTTPException(404, f"No action to undo for {req.canonical!r}.")
    # Clears BOTH the per-run decision and the cross-run positional memory, for
    # every branch below — reported so an operator can see that it happened.
    cleared = _clear_decision(req)
    last = hist[-1]
    action = last.get("action") or last.get("status") or ""

    if action == "merge":
        raise HTTPException(
            400, "A merge cannot be undone automatically — the source record was "
                 "folded in. Re-create the symbol and re-approve it instead.")

    if action == "rename":
        old, new = last.get("from"), last.get("to") or req.canonical
        if not old:
            raise HTTPException(400, "This rename has no recorded source name.")
        if not lib.rename(new, old, actor=req.actor):
            raise HTTPException(404, f"Unknown symbol: {new!r}")
        logger.info("review API | undo rename %r -> %r (actor=%s)",
                    new, old, req.actor)
        # Drop the cross-run redirect too, or future runs would keep applying a
        # rename the operator has just taken back.
        try:
            _memory().clear_rename(old)
        except Exception as exc:
            logger.warning("feedback memory (undo rename) skipped: %s", exc)
        return {"status": "undone", "undone_action": "rename",
                "canonical": old, "symbol": lib.get_symbol(old),
                "memory": cleared}

    if action in ("approve", "reject", "undo"):
        prev = "candidate"
        for ev in reversed(hist[:-1]):
            if ev.get("status"):
                prev = ev["status"]
                break
        if not lib._set_status(req.canonical, prev, "undo", req.actor):
            raise HTTPException(404, f"Unknown symbol: {req.canonical!r}")
        logger.info("review API | undo %s on %r -> status=%s (actor=%s)",
                    action, req.canonical, prev, req.actor)
        return {"status": "undone", "undone_action": action, "reverted_to": prev,
                "symbol": lib.get_symbol(req.canonical), "memory": cleared}

    raise HTTPException(400, f"Action {action!r} cannot be undone.")


@router.get("/review/feedback")
def feedback() -> dict:
    """What the system has LEARNED from humans so far: positive exemplar count,
    negative exemplar count, renames and per-symbol totals.

    This is the honest answer to "did my review change anything?" — it reports
    exemplar learning, which is what actually happened. It does not claim any
    model was trained."""
    return {"kind": "exemplar_learning", **_memory().stats()}


@router.get("/review/feedback/{symbol}")
def feedback_symbol(symbol: str) -> dict:
    """Everything remembered about ONE symbol class: its positive and negative
    exemplars (with provenance and counters) and every positional decision."""
    mem = _memory()
    out = mem.symbol_stats(symbol)
    out["decisions"] = mem.find_decisions(symbol)
    return out


@router.get("/review/pending")
def pending() -> dict:
    """Every candidate symbol awaiting review (oldest first)."""
    return {"pending": _library().review_queue()}


@router.get("/review/library")
def library() -> dict:
    """The whole persistent library (metadata + aliases + features + template
    filenames per symbol)."""
    return _library().load_library()


@router.get("/review/consultants")
def consultants() -> dict:
    """Every known consultant (id, name, symbol count) — Phase 5, read-only."""
    return {"consultants": _consultant_library().list_consultants()}


@router.get("/review/consultant/{consultant}")
def consultant(consultant: str) -> dict:
    """One consultant's full metadata (identity + per-symbol records)."""
    meta = _consultant_library().get_consultant(consultant)
    if meta is None:
        raise HTTPException(404, f"Unknown consultant: {consultant!r}")
    return meta


@router.get("/review/consultant/{consultant}/symbols")
def consultant_symbols(consultant: str) -> dict:
    """One consultant's learned symbols ``{canonical: record}``."""
    clib = _consultant_library()
    if clib.get_consultant(consultant) is None:
        raise HTTPException(404, f"Unknown consultant: {consultant!r}")
    return {"consultant_id": consultant, "symbols": clib.symbols(consultant)}


@router.get("/review/history/{symbol}")
def history(symbol: str) -> dict:
    """The audit history (approve/reject/rename/merge + appearance events) for a
    symbol. Returns an empty list when the symbol is unknown (never 404s, so the
    review UI can show 'no history yet' for a not-yet-stored discovery)."""
    return {"symbol": symbol, "history": _library().history(symbol)}


def _review_crop_path(run_id: str, image_id: str):
    """Validated path to a run's saved review crop (guards path traversal)."""
    base = (get_settings().debug_dir / run_id / "review").resolve()
    p = (base / image_id).resolve()
    if not str(p).startswith(str(base)) or not p.exists():
        return None
    return p


@router.get("/review/image/{run_id}/{image_id}")
def review_image(run_id: str, image_id: str) -> FileResponse:
    """Serve the ACTUAL detected symbol crop saved inside the analysis run — the
    image Human Review renders (never the library). 404 if the crop is absent."""
    p = _review_crop_path(run_id, image_id)
    if p is None:
        raise HTTPException(404, "Review crop not found.")
    return FileResponse(str(p), media_type="image/png")


@router.get("/review/template/{symbol}")
def template(symbol: str) -> FileResponse:
    """Serve a symbol's representative stored template crop as a PNG (for the
    review card image). 404 when the symbol has no stored template."""
    paths = _library().template_paths(symbol)
    if not paths:
        raise HTTPException(404, f"No stored template for symbol: {symbol!r}")
    return FileResponse(str(paths[0]), media_type="image/png")


@router.delete("/review/library/{symbol}")
def delete(symbol: str) -> dict:
    """Delete a symbol's entire directory from the library."""
    lib = _library()
    if not lib.delete_symbol(symbol):
        raise HTTPException(404, f"Unknown symbol: {symbol!r}")
    logger.info("review API | deleted %r", symbol)
    return {"status": "deleted", "symbol": symbol}
