"""Turns signed-off takeoffs into training labels for the custom AI. No extra work for the estimator.

When an estimator approves a takeoff in Breeze, every AI line has been checked: approved at the AI's count,
approved with a corrected count, or rejected. That review says, per legend symbol:

- approved with the AI's count: every mark the AI placed for it is right (a positive example);
- rejected: every mark is wrong (a look-alike the AI must learn to skip);
- approved with another count: the AI missed or over-counted some, so its marks are kept as "unsure";
- added by hand (no AI count): a kind of item the AI missed altogether.

The worker writes one file per takeoff to training/labels/{takeoffId}/{jobId}.json in the drawings storage,
next to the drawing it came from. These files are what the per-customer tuning and the trained detector learn
from, and they double as a running score of the custom AI on real jobs.
"""
from __future__ import annotations

import json
import logging
from typing import Any, Optional

log = logging.getLogger("breeze_custom.labels")

LABEL_PREFIX = "training/labels"


def _norm(s: Optional[str]) -> str:
    return " ".join((s or "").upper().split())


def build_labels(result: dict[str, Any], detections: list[dict[str, Any]], *, takeoff_id: str, job_id: str,
                 pdf_key: Optional[str]) -> dict[str, Any]:
    items = result.get("items") or []
    by_name: dict[str, list[dict]] = {}
    for it in items:
        by_name.setdefault(_norm(it.get("name")), []).append(it)
    lines, marks, missed = [], [], []
    for d in detections:
        ai_qty = int(d.get("aiQty") or 0)
        status = d.get("status") or "pending"
        qty = d.get("qty")
        if ai_qty == 0:
            if status == "approved" and (d.get("unit") or "EA") == "EA" and qty:
                missed.append({"name": d.get("name"), "qty": qty, "category": d.get("category")})
            continue
        found = by_name.get(_norm(d.get("name")), [])
        if status == "rejected":
            verdict = "wrong"
        elif status == "approved" and qty == ai_qty:
            verdict = "right"
        else:
            verdict = "unsure"
        sym = found[0].get("symbolId") if found else None
        lines.append({"name": d.get("name"), "symbolId": sym, "aiQty": ai_qty, "reviewedQty": qty if status != "rejected" else 0,
                      "status": status, "verdict": verdict})
        for it in found:
            marks.append({"id": it.get("id"), "page": it.get("page"), "bboxPt": it.get("bboxPt"), "symbolId": it.get("symbolId"),
                          "kind": it.get("kind"), "method": it.get("method"), "label": verdict})
    ai_total = sum(l["aiQty"] for l in lines)
    reviewed_total = sum(l["reviewedQty"] or 0 for l in lines) + sum(m["qty"] or 0 for m in missed)
    right = sum(min(l["aiQty"], l["reviewedQty"] or 0) for l in lines)
    return {
        "takeoffId": takeoff_id, "jobId": job_id, "pdfKey": pdf_key, "modelVersion": result.get("modelVersion"),
        "engine": result.get("engine", "custom"), "legend": result.get("legend") or [],
        "lines": lines, "marks": marks, "missedByAi": missed,
        # Counts the estimator ended with versus what the AI said: a simple real-job score.
        "score": {"aiQty": ai_total, "reviewedQty": reviewed_total, "agreedQty": right,
                  "recall": round(right / reviewed_total, 3) if reviewed_total else None,
                  "precision": round(right / ai_total, 3) if ai_total else None},
    }


PENDING_SQL = """
select t.id as takeoff_id, t.detections, t.storage_key, j.id as job_id, j.result_key, j.input
from takeoffs t
join lateral (
  select id, result_key, input from ai_jobs
  where takeoff_id = t.id and kind = 'analyze' and status = 'done' and result_key is not null
  order by created_at desc limit 1) j on true
where t.status = 'Approved' and j.input->>'engine' = 'custom'
order by t.id
"""


def collect(conn: Any, storage: Any, done: set[str]) -> int:
    """Writes labels for approved takeoffs read by the custom AI that don't have them yet. Returns how many."""
    with conn.transaction():
        conn.execute("select set_config('app.system', 'on', true)")
        cur = conn.execute(PENDING_SQL)
        cols = [c.name for c in cur.description]
        rows = [dict(zip(cols, r)) for r in cur.fetchall()]
    n = 0
    for r in rows:
        tid, jid = str(r["takeoff_id"]), str(r["job_id"])
        key = f"{LABEL_PREFIX}/{tid}/{jid}.json"
        if key in done:
            continue
        inp = r.get("input") or {}
        if isinstance(inp, str):
            inp = json.loads(inp)
        bucket = inp.get("bucket")
        try:
            storage.get_bytes(key, bucket)
            done.add(key)
            continue  # written earlier
        except Exception:  # noqa: BLE001 - not there yet
            pass
        try:
            result = json.loads(storage.get_bytes(r["result_key"], bucket))
        except Exception as e:  # noqa: BLE001
            log.warning("labels: can't read result %s: %s", r["result_key"], e)
            done.add(key)
            continue
        dets = r["detections"]
        if isinstance(dets, str):
            dets = json.loads(dets)
        lab = build_labels(result, dets or [], takeoff_id=tid, job_id=jid, pdf_key=inp.get("pdfKey") or r.get("storage_key"))
        storage.put_bytes(key, json.dumps(lab, separators=(",", ":")).encode(), "application/json", bucket)
        done.add(key)
        n += 1
        log.info("labels: takeoff %s -> %s (recall %s, precision %s)", tid, key, lab["score"]["recall"], lab["score"]["precision"])
    return n
