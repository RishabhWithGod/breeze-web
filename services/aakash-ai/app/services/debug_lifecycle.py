"""Detection Lifecycle / Decision Trace (Phase 6.5).

A DEBUGGING / EXPLAINABILITY layer only. It reconstructs the lifecycle of every
crop the pipeline produced from data that ALREADY exists — the in-memory
detections + review categories, and the debug artifacts the pipeline already
writes (``template_validation.json`` for per-template PASS/REJECT + exact reason,
``vector_debug.json`` for the vector rejection funnel). It runs AFTER the
AnalysisResult is assembled and writes ONLY into ``debug/<run_id>/`` — it never
touches detection, OCR, template matching, vision, fusion, learning, the
AnalysisResult, the BOQ or any API response. Regression is byte-identical.

Output: ``debug/<run_id>/lifecycle.json`` (+ ``lifecycle/crop_XXXX.png`` crops),
served read-only by ``/api/debug/lifecycle/{run_id}``.
"""
from __future__ import annotations

import json
import logging
from pathlib import Path

logger = logging.getLogger(__name__)

_MAX_CROP_IMAGES = 800     # cap image files; records beyond it keep image_path=None
_PAD = 4


def _read(path: Path):
    try:
        return json.loads(path.read_text())
    except Exception:
        return None


def _stages(rec: dict) -> list[dict]:
    """Colored timeline: Generated → Validated → Classified → Fusion → Final."""
    out = [{"name": "Generated", "status": "green"}]
    v = rec["validation_result"]["status"]
    out.append({"name": "Validated",
                "status": "green" if v == "pass" else "yellow" if v == "warn" else "red"})
    if v == "reject":
        out += [{"name": "Classified", "status": "red"},
                {"name": "Fusion", "status": "red"},
                {"name": "Final JSON", "status": "red"}]
        return out
    cat = rec["classification"].get("category", "")
    out.append({"name": "Classified",
                "status": "yellow" if cat == "unknown" else "red" if cat == "rejected"
                else "green"})
    f = rec["fusion_result"]["status"]
    out.append({"name": "Fusion",
                "status": "green" if f == "included" else "yellow" if f in ("hold", "needs_review")
                else "red" if f == "dropped" else "green"})
    out.append({"name": "Final JSON",
                "status": "green" if rec["json_included"]
                else "yellow" if rec["final_decision"] == "Needs Review" else "red"})
    return out


def _first_existing(run_dir: Path, names: list[str]) -> str | None:
    for n in names:
        if (run_dir / n).exists():
            return n
    return None


def build_lifecycle(*, run_id, detections, needs_review, summary_symbols,
                    known_symbols, unknown_symbols, rejected_symbols,
                    document, settings, detection_ids=None, learning_status=None,
                    suppressed=None, doc_fingerprint: str = "") -> dict | None:
    """Assemble + persist the decision trace for one run. Best-effort; returns
    the trace dict (also written to lifecycle.json) or None on failure.

    ``detection_ids`` / ``learning_status`` / ``suppressed`` come from the human
    feedback stage. They are what keeps the trace and the response in sync: a
    located detection's ``crop_id`` IS the response's ``detection_id``, so a card,
    a JSON entry and a viewer box all address the same thing (requirement 7).
    Passing none of them keeps the old positional ``crop_NNNN`` ids, so a direct
    caller (and every existing test) behaves exactly as before.
    """
    from PIL import Image

    run_dir = settings.debug_dir / run_id
    lif_dir = run_dir / "lifecycle"

    known = {s.name.lower() for s in known_symbols}
    unknown = {s.name.lower() for s in unknown_symbols}
    rejected = {s.name.lower() for s in rejected_symbols}
    pages = {p.number: p for p in document.unique_pages}
    detection_ids = detection_ids or {}
    learning_status = learning_status or {}

    records: list[dict] = []
    n_img = 0
    cid = 0

    def _next_id() -> str:
        nonlocal cid
        cid += 1
        return f"crop_{cid:04d}"

    def _save_crop(page_no, bbox, seq) -> str | None:
        """Write the crop image for a record and return its run-relative path."""
        nonlocal n_img
        page = pages.get(page_no)
        img = getattr(page, "image", None) if page is not None else None
        if img is None or n_img >= _MAX_CROP_IMAGES:
            return None
        h, w = img.shape[:2]
        x0 = max(0, int(bbox["x"]) - _PAD); y0 = max(0, int(bbox["y"]) - _PAD)
        x1 = min(w, int(bbox["x"] + bbox["w"]) + _PAD)
        y1 = min(h, int(bbox["y"] + bbox["h"]) + _PAD)
        if x1 - x0 < 2 or y1 - y0 < 2:
            return None
        lif_dir.mkdir(parents=True, exist_ok=True)
        fn = f"crop_{seq:04d}.png"
        try:
            Image.fromarray(img[y0:y1, x0:x1]).save(lif_dir / fn)
        except Exception:
            return None
        n_img += 1
        return f"lifecycle/{fn}"

    # A) Located detections (vector/template) — real crops, full trace.
    for d in detections:
        low = d.name.lower()
        cat = ("rejected" if low in rejected else "known" if low in known
               else "unknown" if low in unknown else "included")
        final = {"rejected": "Rejected", "known": "Known Symbol",
                 "unknown": "Unknown Symbol"}.get(cat, "Included in JSON")
        bb = {"x": round(d.bbox.x, 1), "y": round(d.bbox.y, 1),
              "w": round(d.bbox.w, 1), "h": round(d.bbox.h, 1)}
        image_path = _save_crop(d.page, bb, cid + 1)
        seq_id = _next_id()
        det_id = detection_ids.get(id(d)) or seq_id
        rec = {
            # The SAME id the response's DetectionRef carries. Kept in the
            # existing ``crop_id`` field so every reader (the review API's
            # decision key, the trace UI, the tests) keeps working unchanged.
            "crop_id": det_id,
            "detection_id": det_id,
            "sequence_id": seq_id,
            "image_path": image_path,
            "page": d.page,
            "bounding_box": bb,
            "detection_source": d.source,
            "candidate_name": d.name,
            "confidence": round(float(d.confidence), 3),
            "validation_result": {"status": "pass", "reason": ""},
            "classification": {"category": cat, "detail": ""},
            "fusion_result": {"status": "included", "detail": ""},
            "final_decision": final,
            "reject_reason": "",
            "json_included": True,
            "merged_into": None,
            "count": 1,
            "learning_status": learning_status.get(det_id, "unverified"),
            "in_final_json": True,
        }
        rec["stages"] = _stages(rec)
        records.append(rec)

    # A2) Detections human feedback SUPPRESSED. They are deliberately visible
    #     here and nowhere else: the audit trail keeps them, the counts and the
    #     BOQ never see them (requirement 9).
    for s in (suppressed or []):
        bb = {"x": s.bbox[0], "y": s.bbox[1], "w": s.bbox[2], "h": s.bbox[3]}
        image_path = _save_crop(s.page, bb, cid + 1)
        seq_id = _next_id()
        why = ("a human rejected this detection"
               if s.reason == "human_rejected_detection"
               else f"visually matches a rejected example ({s.similarity})")
        rec = {
            "crop_id": s.detection_id,
            "detection_id": s.detection_id,
            "sequence_id": seq_id,
            "image_path": image_path,
            "page": s.page,
            "bounding_box": bb,
            "detection_source": s.source,
            "candidate_name": s.name,
            "confidence": s.confidence,
            "validation_result": {"status": "pass", "reason": ""},
            "classification": {"category": "rejected", "detail": s.reason},
            "fusion_result": {"status": "dropped", "detail": why},
            "final_decision": "Rejected",
            "reject_reason": f"human feedback: {why}",
            "json_included": False,
            "merged_into": None,
            "count": 1,
            "learning_status": "rejected",
            "in_final_json": False,
            "suppressed_by": s.reason,
            "matched_exemplar": s.matched_exemplar,
        }
        rec["stages"] = _stages(rec)
        records.append(rec)

    # B) Rejected legend/template crops (exact reason from template_validation.json).
    tv = _read(run_dir / "template_validation.json") or []
    passed_templates = 0
    for entry in tv if isinstance(tv, list) else []:
        if entry.get("passed"):
            passed_templates += 1
            continue
        name = entry.get("name", "?")
        safe = name.replace(" ", "_").replace("/", "_")
        img_name = _first_existing(run_dir, [
            f"tmpl_{safe}.png", f"extract_{safe}_search_region.png",
            f"extract_{safe}_row.png"])
        rec = {
            "crop_id": _next_id(),
            "image_path": img_name,
            "page": None,
            "bounding_box": {"w": entry.get("width"), "h": entry.get("height"),
                             "aspect_ratio": entry.get("aspect_ratio")},
            "detection_source": "legend",
            "candidate_name": name,
            "confidence": None,
            "validation_result": {"status": "reject", "reason": entry.get("reason", "")},
            "classification": {"category": "n/a", "detail": ""},
            "fusion_result": {"status": "n/a", "detail": ""},
            "final_decision": "Rejected",
            "reject_reason": entry.get("reason", ""),
            "json_included": False,
            "merged_into": None,
            "count": 1,
        }
        rec["stages"] = _stages(rec)
        records.append(rec)

    # C) Needs-Review items (Vision discovery / disagreement) — actual run crop.
    for item in needs_review:
        image_path = f"review/{item.image_id}" if getattr(item, "image_id", None) else None
        rec = {
            "crop_id": _next_id(),
            "image_path": image_path,
            "page": item.page,
            "bounding_box": None,
            "detection_source": item.source or "vision",
            "candidate_name": item.name,
            "confidence": round(float(item.confidence or 0.0), 3),
            "validation_result": {"status": "pass", "reason": ""},
            "classification": {"category": "unknown", "detail": item.reason or ""},
            "fusion_result": {"status": "hold", "detail": item.reason or ""},
            "final_decision": "Needs Review",
            "reject_reason": "",
            "json_included": False,
            "merged_into": None,
            "count": item.count or 1,
        }
        rec["stages"] = _stages(rec)
        records.append(rec)

    # D) Vector rejection funnel — aggregate (per-crop images are not preserved by
    #    the detector, so these are honest count summaries with the exact reason).
    vd = _read(run_dir / "vector_debug.json") or {}
    filters = vd.get("filters", {}) if isinstance(vd, dict) else {}
    vector_filtered_total = 0
    for key, count in filters.items():
        if not str(key).startswith("filtered_") or not count:
            continue
        vector_filtered_total += int(count)
        reason = str(key)[len("filtered_"):].replace("_", " ")
        rec = {
            "crop_id": _next_id(),
            "image_path": None,
            "page": None,
            "bounding_box": None,
            "detection_source": "vector",
            "candidate_name": f"(vector filtered ×{count}: {reason})",
            "confidence": None,
            "validation_result": {"status": "reject", "reason": key},
            "classification": {"category": "n/a", "detail": ""},
            "fusion_result": {"status": "n/a", "detail": ""},
            "final_decision": "Rejected",
            "reject_reason": key,
            "json_included": False,
            "merged_into": None,
            "count": int(count),
        }
        rec["stages"] = _stages(rec)
        records.append(rec)

    # --- statistics ---------------------------------------------------------
    def _has(reason: str, *needles: str) -> bool:
        r = (reason or "").lower()
        return any(n in r for n in needles)

    included = sum(1 for r in records if r["json_included"])
    review_n = sum(r["count"] for r in records if r["final_decision"] == "Needs Review")
    merged_n = sum(1 for r in records if r["final_decision"] == "Merged")
    rejected_n = sum(r["count"] for r in records
                     if r["validation_result"]["status"] == "reject")
    unknown_n = sum(1 for r in records if r["final_decision"] == "Unknown Symbol")
    duplicate_n = sum(r["count"] for r in records
                      if _has(r["reject_reason"], "duplicate"))
    tiny_n = sum(r["count"] for r in records
                 if _has(r["reject_reason"], "small", "tiny", "min_side", "min side"))
    total = sum(r["count"] for r in records)
    passed_validation = sum(1 for r in records
                            if r["validation_result"]["status"] == "pass") + passed_templates

    trace = {
        "run_id": run_id,
        "project_name": getattr(document, "project_name", ""),
        # Scopes every review action taken from the trace to THIS drawing, so a
        # decision recorded here is replayable on the next run of the same PDF.
        "document_fingerprint": doc_fingerprint,
        "statistics": {
            "total_crops": total,
            "passed_validation": passed_validation,
            "rejected": rejected_n,
            "merged": merged_n,
            "included": included,
            "needs_review": review_n,
            "unknown": unknown_n,
            "duplicate": duplicate_n,
            "tiny_glyph": tiny_n,
            # How many candidates human feedback removed on the way to the final
            # JSON, and how many survivors carry a human-verified exemplar.
            "human_suppressed": len(suppressed or []),
            "human_verified": sum(1 for r in records
                                  if r.get("learning_status") == "human_verified"),
        },
        "crops": records,
    }
    run_dir.mkdir(parents=True, exist_ok=True)
    (run_dir / "lifecycle.json").write_text(json.dumps(trace, indent=2))
    logger.info("Decision Trace | %d crop record(s), %d image(s) → %s",
                len(records), n_img, run_dir / "lifecycle.json")
    return trace
