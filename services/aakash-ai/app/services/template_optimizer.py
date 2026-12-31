"""AI Optimization & Continuous Learning (Phase 6).

A purely-ADDITIVE optimization layer over the global ``symbol_library`` and the
per-consultant ``consultant_library``. It maintains per-template quality metrics,
detects duplicates, classifies template health, ranks templates, and produces a
learning report — WITHOUT touching any detection algorithm, OCR, vision, vector
or fusion logic, and without ever deleting a template.

Storage is a sidecar so the existing library files are never restructured:

    symbol_library/symbols/<slug>/template_stats.json      # {filename: STATS}
    consultant_library/consultants/<id>/template_stats.json# {"<symbol>::<file>": STATS}

STATS schema (FEATURE 1):
    quality_score success_count failure_count last_used last_matched
    last_verified average_match_score false_positive_count false_negative_count
    confidence_history health duplicate_of duplicate_score (+ internal ``rejected``)

The only detection-path use is :func:`order_by_quality` (ranking the crops the
matcher SUPPLIES — itself gated off by default), so existing benchmarks stay
byte-identical. Everything else is read/write of the sidecars + a JSON report.
"""
from __future__ import annotations

import json
import logging
import math
from pathlib import Path
from typing import Any

import numpy as np

try:
    import cv2
except Exception:  # pragma: no cover
    cv2 = None

from app.services.symbol_library import _now

logger = logging.getLogger(__name__)

# --- tuning ---------------------------------------------------------------- #
_HIST_MAX = 50            # confidence_history cap
_WEAK_Q = 0.40            # quality below this → WEAK
_ARCHIVE_Q = 0.20         # quality below this → ARCHIVED
_DUP_THRESHOLD = 0.90     # combined similarity at/above which a crop is a duplicate
_STATS_FILE = "template_stats.json"
_REPORT_FILE = "learning_report.json"
_INDEX_FILE = "optimizer_index.json"

HEALTH_ACTIVE = "ACTIVE"
HEALTH_WEAK = "WEAK"
HEALTH_DUPLICATE = "DUPLICATE"
HEALTH_REJECTED = "REJECTED"
HEALTH_ARCHIVED = "ARCHIVED"


# =========================================================================== #
# Stats model + scoring
# =========================================================================== #
def default_stats() -> dict:
    return {
        "quality_score": 0.5,
        "success_count": 0,
        "failure_count": 0,
        "last_used": "",
        "last_matched": "",
        "last_verified": "",
        "average_match_score": 0.0,
        "false_positive_count": 0,
        "false_negative_count": 0,
        "confidence_history": [],
        "health": HEALTH_ACTIVE,
        "duplicate_of": None,
        "duplicate_score": 0.0,
        "rejected": False,
        # Phase A — the crop was drawn/corrected by a human in the review UI.
        # Ground truth: it outranks every machine-derived crop (see
        # ``order_by_quality``) and earns the largest quality bonus. Absent from
        # every pre-Phase-A sidecar, where it defaults to False — so existing
        # stats and rankings are unchanged.
        "human_verified": False,
        "human_verified_at": "",
    }


def quality_score(s: dict) -> float:
    """Deterministic 0..1 quality from the accumulated counters (FEATURE 3).

    A Laplace-smoothed success rate and the running average match score are the
    two main drivers; a verified template gets a bonus; false positives/negatives
    and duplicate/rejected status are penalties. Being a pure function of the
    stats, it is fully reproducible by :func:`recalculate_scores`.

    Phase A adds one term: a crop a human drew or corrected in the review UI is
    ground truth and gets the largest single bonus. It defaults to False, so a
    pre-Phase-A sidecar scores exactly as it did before."""
    s_ok, s_bad = int(s.get("success_count", 0)), int(s.get("failure_count", 0))
    sr = (s_ok + 1) / (s_ok + s_bad + 2)                 # Laplace-smoothed
    ams = max(0.0, min(1.0, float(s.get("average_match_score", 0.0))))
    verified = 1.0 if s.get("last_verified") else 0.0
    q = 0.10 + 0.35 * sr + 0.35 * ams + 0.20 * verified
    if s.get("human_verified") and not s.get("rejected"):
        q += 0.25
    q -= min(0.25, 0.05 * (int(s.get("false_positive_count", 0))
                           + int(s.get("false_negative_count", 0))))
    if s.get("duplicate_of"):
        q -= 0.10
    if s.get("rejected"):
        q = min(q, 0.15)
    return round(max(0.0, min(1.0, q)), 4)


def health_of(s: dict) -> str:
    """Health label (FEATURE 5). REJECTED and DUPLICATE are explicit states;
    otherwise derived from quality. Never implies deletion — ARCHIVED is a state."""
    if s.get("rejected"):
        return HEALTH_REJECTED
    if s.get("duplicate_of"):
        return HEALTH_DUPLICATE
    q = float(s.get("quality_score", 0.0))
    if q < _ARCHIVE_Q and int(s.get("success_count", 0)) == 0:
        return HEALTH_ARCHIVED
    if q < _WEAK_Q:
        return HEALTH_WEAK
    return HEALTH_ACTIVE


def _recompute(s: dict) -> dict:
    for k, v in default_stats().items():
        s.setdefault(k, v)
    s["quality_score"] = quality_score(s)
    s["health"] = health_of(s)
    return s


def _apply_detection(s: dict, match_score: float) -> None:
    s["success_count"] = int(s.get("success_count", 0)) + 1
    c = s["success_count"]
    prev = float(s.get("average_match_score", 0.0))
    ms = max(0.0, min(1.0, float(match_score)))
    s["average_match_score"] = round((prev * (c - 1) + ms) / c, 4)
    hist = s.setdefault("confidence_history", [])
    hist.append(round(ms, 4))
    del hist[:-_HIST_MAX]
    s["last_used"] = s["last_matched"] = _now()


def _apply_approval(s: dict) -> None:
    s["success_count"] = int(s.get("success_count", 0)) + 1
    s["last_verified"] = s["last_used"] = _now()
    s["rejected"] = False


def _apply_human_verified(s: dict) -> None:
    """Phase A — the crop was drawn or corrected by a human in the review UI."""
    s["human_verified"] = True
    s["human_verified_at"] = s["last_verified"] = s["last_used"] = _now()
    s["rejected"] = False


def _apply_rejection(s: dict) -> None:
    s["failure_count"] = int(s.get("failure_count", 0)) + 1
    s["false_positive_count"] = int(s.get("false_positive_count", 0)) + 1
    s["rejected"] = True
    s["last_used"] = _now()


# =========================================================================== #
# Sidecar IO (+ cache) — FEATURE 8
# =========================================================================== #
_STATS_CACHE: dict[str, tuple[float, dict]] = {}
_FEATURE_CACHE: dict[str, tuple[float, list]] = {}


def _read_json(path: Path) -> Any:
    try:
        return json.loads(path.read_text())
    except Exception:
        return None


def _write_json(path: Path, data: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2, sort_keys=True))


def _load_stats(path: Path) -> dict:
    """Read a stats sidecar with an mtime-keyed cache (no repeated disk reads)."""
    key = str(path)
    try:
        mt = path.stat().st_mtime
    except OSError:
        return {}
    cached = _STATS_CACHE.get(key)
    if cached and cached[0] == mt:
        return cached[1]
    data = _read_json(path) or {}
    _STATS_CACHE[key] = (mt, data)
    return data


def _save_stats(path: Path, data: dict) -> None:
    _write_json(path, data)
    try:
        _STATS_CACHE[str(path)] = (path.stat().st_mtime, data)
    except OSError:
        pass


def clear_cache() -> None:
    _STATS_CACHE.clear()
    _FEATURE_CACHE.clear()


# =========================================================================== #
# Library adapters — enumerate (symbol, template-key, crop-path, sidecar)
# =========================================================================== #
def _global_entries(lib) -> list[tuple[str, list[tuple[str, Path]], Path]]:
    """(symbol, [(file_key, crop_path)], sidecar_path) for the global library."""
    out = []
    for name in lib.list_symbols():
        paths = lib.template_paths(name)
        keys = [(p.name, p) for p in paths]
        out.append((name, keys, lib._sym_dir(name) / _STATS_FILE))
    return out


def _consultant_entries(clib, cid: str) -> tuple[list[tuple[str, list[tuple[str, Path]]]], Path]:
    """([(symbol, [(file_key, crop_path)])], sidecar_path) for one consultant."""
    tdir = clib._cdir(cid) / "templates"
    syms = []
    for sname, rec in clib.symbols(cid).items():
        keys = [(fn, tdir / fn) for fn in rec.get("templates", [])]
        syms.append((sname, keys))
    return syms, clib._cdir(cid) / _STATS_FILE


# =========================================================================== #
# Continuous-learning entry points (called by pipeline / review) — FEATURE 3
# =========================================================================== #
def _update(sidecar: Path, keys: list[str], fn, *args) -> None:
    if not keys:
        return
    data = dict(_load_stats(sidecar))
    for k in keys:
        s = dict(data.get(k) or default_stats())
        fn(s, *args)
        data[k] = _recompute(s)
    _save_stats(sidecar, data)


def record_detection(lib, name: str, match_score: float,
                     consultant_lib=None, consultant_id: str | None = None) -> None:
    """A successful detection updates the symbol's template stats in the global
    library (and the consultant's, when identified). Best-effort; never raises
    into the pipeline."""
    try:
        sc = lib._sym_dir(name) / _STATS_FILE
        keys = [p.name for p in lib.template_paths(name)]
        _update(sc, keys, _apply_detection, match_score)
    except Exception as exc:  # pragma: no cover
        logger.debug("optimizer detection(global) skipped for %r: %s", name, exc)
    if consultant_lib is not None and consultant_id:
        try:
            rec = consultant_lib.get_symbol(consultant_id, name) or {}
            sc = consultant_lib._cdir(consultant_id) / _STATS_FILE
            keys = [f"{name}::{fn}" for fn in rec.get("templates", [])]
            _update(sc, keys, _apply_detection, match_score)
        except Exception as exc:  # pragma: no cover
            logger.debug("optimizer detection(consultant) skipped: %s", exc)


def record_review(lib, name: str, approved: bool,
                  consultant_targets: list[tuple[str, str]] | None = None,
                  consultant_lib=None) -> None:
    """A human approval raises the symbol's template quality; a rejection lowers
    it (FEATURE 3). Applied to the global library and every mirrored consultant."""
    fn = _apply_approval if approved else _apply_rejection
    try:
        sc = lib._sym_dir(name) / _STATS_FILE
        keys = [p.name for p in lib.template_paths(name)]
        _update(sc, keys, fn)
    except Exception as exc:  # pragma: no cover
        logger.debug("optimizer review(global) skipped for %r: %s", name, exc)
    if consultant_lib is not None and consultant_targets:
        for cid, _cname in consultant_targets:
            try:
                rec = consultant_lib.get_symbol(cid, name) or {}
                sc = consultant_lib._cdir(cid) / _STATS_FILE
                keys = [f"{name}::{fn2}" for fn2 in rec.get("templates", [])]
                _update(sc, keys, fn)
            except Exception as exc:  # pragma: no cover
                logger.debug("optimizer review(consultant %s) skipped: %s", cid, exc)


def record_human_verified(lib, name: str, filenames: list[str],
                          consultant_files: dict[str, list[str]] | None = None,
                          consultant_lib=None) -> int:
    """Phase A — flag the named template crops as human-corrected ground truth.

    ``filenames`` are the ``template_<n>.png`` files just written into the GLOBAL
    library for ``name``; ``consultant_files`` maps ``consultant_id`` to the files
    written into that consultant's store. Only the listed crops are promoted — a
    symbol's other, machine-derived templates keep their own stats. Reuses the
    same sidecars every other optimizer counter lives in (no parallel store).
    Returns how many crops were marked. Best-effort; never raises into a review
    action."""
    marked = 0
    if filenames:
        try:
            _update(lib._sym_dir(name) / _STATS_FILE, list(filenames),
                    _apply_human_verified)
            marked += len(filenames)
        except Exception as exc:  # pragma: no cover
            logger.debug("optimizer human_verified(global) skipped for %r: %s", name, exc)
    if consultant_lib is not None and consultant_files:
        for cid, files in consultant_files.items():
            if not files:
                continue
            try:
                _update(consultant_lib._cdir(cid) / _STATS_FILE,
                        [f"{name}::{fn}" for fn in files], _apply_human_verified)
                marked += len(files)
            except Exception as exc:  # pragma: no cover
                logger.debug("optimizer human_verified(consultant %s) skipped: %s",
                             cid, exc)
    if marked:
        logger.info("optimizer | %d crop(s) marked human_verified for %r", marked, name)
    return marked


# =========================================================================== #
# Ranking (FEATURE 2) — used ONLY inside the gated matcher supply
# =========================================================================== #
def order_by_quality(stats_by_key: dict, keys: list[str]) -> list[str]:
    """Return ``keys`` ordered best-first by human verification → quality_score →
    average_match_score → verification → recent usage. Missing stats sort last
    (neutral). Pure; does not touch disk. Callers use this to supply the BEST
    crop first.

    A human-corrected crop (Phase A) is the FIRST sort key, so it outranks every
    machine-derived crop regardless of accumulated score — that is the promotion
    a manual re-crop buys. A crop the operator later rejected loses the promotion
    so a bad correction cannot pin itself to the top."""
    def rank(k: str):
        s = stats_by_key.get(k) or {}
        return (
            1.0 if (s.get("human_verified") and not s.get("rejected")) else 0.0,
            float(s.get("quality_score", 0.0)),
            float(s.get("average_match_score", 0.0)),
            1.0 if s.get("last_verified") else 0.0,
            s.get("last_used", ""),
        )
    return sorted(keys, key=rank, reverse=True)


def best_global_crop(lib, name: str):
    """The single highest-quality stored crop for a global symbol (grayscale),
    or None. Used by the matcher's (gated) global supply so the best template is
    matched first."""
    paths = {p.name: p for p in lib.template_paths(name)}
    if not paths or cv2 is None:
        return None
    stats = _load_stats(lib._sym_dir(name) / _STATS_FILE)
    best = order_by_quality(stats, list(paths))[0]
    img = cv2.imread(str(paths[best]), cv2.IMREAD_GRAYSCALE)
    return img if img is not None and img.size else None


def best_consultant_crop(clib, consultant_id: str, name: str):
    """The single highest-quality stored crop for a consultant symbol."""
    rec = clib.get_symbol(consultant_id, name) or {}
    files = rec.get("templates", [])
    if not files or cv2 is None:
        return None
    stats = _load_stats(clib._cdir(consultant_id) / _STATS_FILE)
    keys = [f"{name}::{fn}" for fn in files]
    best = order_by_quality(stats, keys)[0]
    fn = best.split("::", 1)[1]
    p = clib._cdir(consultant_id) / "templates" / fn
    img = cv2.imread(str(p), cv2.IMREAD_GRAYSCALE) if p.exists() else None
    return img if img is not None and img.size else None


# =========================================================================== #
# Duplicate detection (FEATURE 4)
# =========================================================================== #
def _hu_vector(img: np.ndarray) -> list[float]:
    key_ok = img is not None and getattr(img, "size", 0)
    if not key_ok or cv2 is None:
        return []
    m = cv2.moments((img < 200).astype(np.uint8) * 255)
    hu = cv2.HuMoments(m).flatten()
    out = []
    for h in hu:
        out.append(0.0 if h == 0 else -math.copysign(1.0, h) * math.log10(abs(h)))
    return out


def _feature_vector(path: Path, img: np.ndarray) -> list[float]:
    key = str(path)
    try:
        mt = path.stat().st_mtime
    except OSError:
        return _hu_vector(img)
    cached = _FEATURE_CACHE.get(key)
    if cached and cached[0] == mt:
        return cached[1]
    vec = _hu_vector(img)
    _FEATURE_CACHE[key] = (mt, vec)
    return vec


def _ncc(a: np.ndarray, b: np.ndarray) -> float:
    if cv2 is None or a is None or b is None or not a.size or not b.size:
        return 0.0
    try:
        h, w = a.shape[:2]
        b2 = cv2.resize(b, (max(1, w), max(1, h)))
        res = cv2.matchTemplate(a, b2, cv2.TM_CCOEFF_NORMED)
        return float(res.max())
    except Exception:
        return 0.0


def similarity(a: np.ndarray, b: np.ndarray,
               va: list[float] | None = None, vb: list[float] | None = None) -> dict:
    """Combined duplicate similarity from four measures (FEATURE 4):
    Template NCC, Hu-moment similarity, feature (Hu vector) distance, and shape
    (size/aspect) similarity. Returns the components + a weighted ``combined``."""
    va = va if va is not None else _hu_vector(a)
    vb = vb if vb is not None else _hu_vector(b)
    ncc = _ncc(a, b)
    if va and vb:
        dist = math.sqrt(sum((x - y) ** 2 for x, y in zip(va, vb)))
        feat_sim = 1.0 / (1.0 + dist)
    else:
        dist, feat_sim = float("inf"), 0.0
    ha, wa = (a.shape[:2] if a is not None and a.size else (1, 1))
    hb, wb = (b.shape[:2] if b is not None and b.size else (1, 1))
    area = min(ha * wa, hb * wb) / max(1, max(ha * wa, hb * wb))
    aspa, aspb = wa / max(1, ha), wb / max(1, hb)
    asp = min(aspa, aspb) / max(1e-6, max(aspa, aspb))
    shape_sim = 0.5 * area + 0.5 * asp
    combined = round(0.45 * ncc + 0.30 * feat_sim + 0.25 * shape_sim, 4)
    return {"ncc": round(ncc, 4), "hu_feature_similarity": round(feat_sim, 4),
            "feature_distance": round(dist, 4) if dist != float("inf") else None,
            "shape_similarity": round(shape_sim, 4), "combined": combined}


def _mark_duplicates(entries_crops: list[tuple[str, np.ndarray, Path]],
                     data: dict) -> int:
    """Within one template set, mark each crop that is ≥threshold-similar to an
    EARLIER crop as a duplicate of it (never removes anything)."""
    marked = 0
    vecs = {k: _feature_vector(p, img) for k, img, p in entries_crops}
    for i in range(len(entries_crops)):
        ki, imgi, _pi = entries_crops[i]
        best_of, best_sc = None, 0.0
        for j in range(i):
            kj, imgj, _pj = entries_crops[j]
            sim = similarity(imgi, imgj, vecs[ki], vecs[kj])["combined"]
            if sim >= _DUP_THRESHOLD and sim > best_sc:
                best_of, best_sc = kj, sim
        s = dict(data.get(ki) or default_stats())
        if best_of is not None:
            s["duplicate_of"], s["duplicate_score"] = best_of, best_sc
            marked += 1
        else:
            s["duplicate_of"], s["duplicate_score"] = None, 0.0
        data[ki] = _recompute(s)
    return marked


# =========================================================================== #
# Maintenance functions (FEATURE 6) — never modify/delete approved templates
# =========================================================================== #
def recalculate_scores(lib, clib=None) -> int:
    """Recompute every template's quality_score + health from its counters."""
    n = 0
    for _name, keys, sc in _global_entries(lib):
        data = dict(_load_stats(sc))
        for k, _p in keys:
            data[k] = _recompute(dict(data.get(k) or default_stats()))
            n += 1
        if keys:
            _save_stats(sc, data)
    if clib is not None:
        for c in clib.list_consultants():
            syms, sc = _consultant_entries(clib, c["consultant_id"])
            data = dict(_load_stats(sc))
            touched = False
            for sname, keys in syms:
                for fn, _p in keys:
                    kk = f"{sname}::{fn}"
                    data[kk] = _recompute(dict(data.get(kk) or default_stats()))
                    n += 1
                    touched = True
            if touched:
                _save_stats(sc, data)
    return n


def _load_crops(keys: list[tuple[str, Path]], prefix: str = "") -> list[tuple[str, np.ndarray, Path]]:
    out = []
    if cv2 is None:
        return out
    for fk, p in keys:
        if not p.exists():
            continue
        img = cv2.imread(str(p), cv2.IMREAD_GRAYSCALE)
        if img is not None and img.size:
            out.append((f"{prefix}{fk}", img, p))
    return out


def detect_duplicates(lib, clib=None) -> int:
    """Mark duplicate templates across both libraries (per template set)."""
    total = 0
    for name, keys, sc in _global_entries(lib):
        crops = _load_crops(keys)
        if len(crops) < 2:
            continue
        data = dict(_load_stats(sc))
        total += _mark_duplicates(crops, data)
        _save_stats(sc, data)
    if clib is not None:
        for c in clib.list_consultants():
            syms, sc = _consultant_entries(clib, c["consultant_id"])
            data = dict(_load_stats(sc))
            changed = False
            for sname, keys in syms:
                crops = _load_crops(keys, prefix=f"{sname}::")
                if len(crops) < 2:
                    continue
                total += _mark_duplicates(crops, data)
                changed = True
            if changed:
                _save_stats(sc, data)
    return total


def validate_templates(lib, clib=None) -> dict:
    """Verify every stats entry points at a real, loadable crop. Reports issues;
    never deletes or edits a template image (approved templates are untouched)."""
    issues: list[dict] = []
    for name, keys, sc in _global_entries(lib):
        present = {k for k, _ in keys}
        for k in _load_stats(sc):
            if k not in present:
                issues.append({"library": "global", "symbol": name, "template": k,
                               "issue": "stats reference a missing template file"})
    if clib is not None:
        for c in clib.list_consultants():
            cid = c["consultant_id"]
            syms, sc = _consultant_entries(clib, cid)
            present = {f"{s}::{fk}" for s, keys in syms for fk, _ in keys}
            for k in _load_stats(sc):
                if k not in present:
                    issues.append({"library": "consultant", "consultant_id": cid,
                                   "template": k, "issue": "stats reference a missing file"})
    return {"checked_ok": not issues, "issues": issues}


def rebuild_indexes(lib, clib=None) -> dict:
    """(Re)build a lightweight symbol→best-template index for fast lookups.
    Written as ``optimizer_index.json`` beside each library root (additive)."""
    gindex = {}
    for name, keys, sc in _global_entries(lib):
        stats = _load_stats(sc)
        ordered = order_by_quality(stats, [k for k, _ in keys])
        gindex[name] = {"templates": ordered,
                        "best": ordered[0] if ordered else None,
                        "quality": (stats.get(ordered[0], {}) or {}).get("quality_score")
                        if ordered else None}
    _write_json(lib.root / _INDEX_FILE, {"symbols": gindex, "updated": _now()})
    cindex = {}
    if clib is not None:
        for c in clib.list_consultants():
            cid = c["consultant_id"]
            syms, sc = _consultant_entries(clib, cid)
            stats = _load_stats(sc)
            per = {}
            for sname, keys in syms:
                ordered = order_by_quality(stats, [f"{sname}::{fk}" for fk, _ in keys])
                per[sname] = ordered[0] if ordered else None
            cindex[cid] = per
        _write_json(clib.root / _INDEX_FILE, {"consultants": cindex, "updated": _now()})
    return {"global_symbols": len(gindex), "consultants": len(cindex)}


def optimize_library(lib, clib=None) -> dict:
    """Full maintenance pass (FEATURE 6): recalc scores → detect duplicates →
    rebuild indexes → validate → write the learning report. Only stats/indexes
    are written; no template image is ever modified or deleted."""
    scored = recalculate_scores(lib, clib)
    dupes = detect_duplicates(lib, clib)
    recalculate_scores(lib, clib)                 # fold duplicate penalty into q
    idx = rebuild_indexes(lib, clib)
    val = validate_templates(lib, clib)
    report = learning_report(lib, clib, write=True)
    summary = {"templates_scored": scored, "duplicates_marked": dupes,
               "indexes": idx, "validation": val,
               "report_totals": report.get("totals", {})}
    logger.info("optimize_library | scored=%d duplicates=%d valid=%s",
                scored, dupes, val["checked_ok"])
    return summary


# =========================================================================== #
# Consultant optimization (FEATURE 7)
# =========================================================================== #
def consultant_optimization(clib) -> list[dict]:
    """Per-consultant learning stats: top/most-used/weak/new symbols, growth and
    a short learning history (derived from the consultant metadata + stats)."""
    out = []
    for c in clib.list_consultants():
        cid = c["consultant_id"]
        syms = clib.symbols(cid)
        stats = _load_stats(clib._cdir(cid) / _STATS_FILE)

        def q_of(sname: str) -> float:
            ks = [f"{sname}::{fn}" for fn in syms[sname].get("templates", [])]
            vals = [float((stats.get(k) or {}).get("quality_score", 0.0)) for k in ks]
            return max(vals) if vals else 0.0

        rows = [{
            "symbol": s, "usage_count": syms[s].get("usage_count", 0),
            "approved_count": syms[s].get("approved_count", 0),
            "rejected_count": syms[s].get("rejected_count", 0),
            "status": syms[s].get("status"), "quality": round(q_of(s), 4),
            "created_at": syms[s].get("created_at", ""),
        } for s in syms]
        by_use = sorted(rows, key=lambda r: r["usage_count"], reverse=True)
        by_q = sorted(rows, key=lambda r: r["quality"], reverse=True)
        weak = [r for r in rows if r["quality"] < _WEAK_Q]
        new = sorted(rows, key=lambda r: r["created_at"], reverse=True)[:5]
        out.append({
            "consultant_id": cid,
            "consultant_name": c.get("consultant_name", ""),
            "symbol_count": len(rows),
            "top_symbols": [r["symbol"] for r in by_q[:5]],
            "most_used_symbols": [r["symbol"] for r in by_use[:5]],
            "weak_symbols": [r["symbol"] for r in weak],
            "new_symbols": [r["symbol"] for r in new],
            "symbol_growth": len(rows),
            "learning_history": {
                "approved": sum(r["approved_count"] for r in rows),
                "rejected": sum(r["rejected_count"] for r in rows),
                "verified_symbols": sum(1 for r in rows if r["status"] == "verified"),
            },
        })
    return out


# =========================================================================== #
# Analytics / report (FEATURE 9)
# =========================================================================== #
def _iter_all_stats(lib, clib=None):
    for name, keys, sc in _global_entries(lib):
        data = _load_stats(sc)
        for k, _p in keys:
            yield ("global", None, name, k, data.get(k) or default_stats())
    if clib is not None:
        for c in clib.list_consultants():
            cid = c["consultant_id"]
            syms, sc = _consultant_entries(clib, cid)
            data = _load_stats(sc)
            for sname, keys in syms:
                for fk, _p in keys:
                    kk = f"{sname}::{fk}"
                    yield ("consultant", cid, sname, kk, data.get(kk) or default_stats())


def statistics(lib, clib=None) -> dict:
    total = active = weak = duplicate = rejected = archived = verified = 0
    human = 0
    conf_sum = conf_n = 0.0
    for _scope, _cid, _sym, _k, s in _iter_all_stats(lib, clib):
        total += 1
        human += bool(s.get("human_verified"))
        h = s.get("health")
        active += h == HEALTH_ACTIVE
        weak += h == HEALTH_WEAK
        duplicate += h == HEALTH_DUPLICATE
        rejected += h == HEALTH_REJECTED
        archived += h == HEALTH_ARCHIVED
        if s.get("last_verified"):
            verified += 1
        conf_sum += float(s.get("quality_score", 0.0))
        conf_n += 1
    return {
        "total_templates": total, "active_templates": active, "weak_templates": weak,
        "duplicates": duplicate, "rejected": rejected, "archived": archived,
        "verified": verified, "human_verified": human,
        "average_confidence": round(conf_sum / conf_n, 4) if conf_n else 0.0,
    }


def templates_overview(lib, clib=None, symbol: str | None = None) -> list[dict]:
    out = []
    for scope, cid, sym, k, s in _iter_all_stats(lib, clib):
        if symbol and sym.lower() != symbol.lower():
            continue
        out.append({"scope": scope, "consultant_id": cid, "symbol": sym,
                    "template": k, **{kk: s.get(kk) for kk in default_stats()}})
    return out


def duplicates_overview(lib, clib=None) -> list[dict]:
    return [row for row in templates_overview(lib, clib) if row.get("duplicate_of")]


def learning_report(lib, clib=None, write: bool = False) -> dict:
    """Assemble ``learning_report.json`` (FEATURE 9)."""
    stats = statistics(lib, clib)
    consultants = consultant_optimization(clib) if clib is not None else []
    report = {
        "generated_at": _now(),
        "totals": stats,
        "consultant_statistics": consultants,
        "growth_history": {
            "global_symbols": len(lib.list_symbols()),
            "consultants": len(consultants),
            "consultant_symbols": sum(c["symbol_count"] for c in consultants),
        },
    }
    if write:
        try:
            _write_json(lib.root / _REPORT_FILE, report)
        except Exception as exc:  # pragma: no cover
            logger.debug("learning_report write skipped: %s", exc)
    return report
