"""Stage 3 (secondary) — OpenCV template matching.

Templates are extracted from the legend page using its real geometry: the
embedded word boxes (``page.words``, in PDF points, converted to pixels via
``page.scale``) give the true position of every legend row, and the graphical
symbol is the ink that sits in that row *without* a word box covering it. Each
template is named by the row's canonical device description and matched across
every drawing sheet with multi-scale normalised cross-correlation; overlapping
hits are removed with IoU non-maximum suppression.

This replaces an earlier implementation that fabricated crops from an
alphabetical row index and a fixed "left 12%" strip — those crops had no
relation to where symbols actually were, so they matched nothing useful. The
public API (``match_templates``) and its return type are unchanged; if no
templates can be built this stage still simply returns an empty list.
"""
from __future__ import annotations

import logging
import time
from functools import lru_cache

import numpy as np

from app.config import get_settings
from app.models.schemas import BoundingBox, SymbolDetection
from app.services.legend_detector import (
    LegendResult,
    _is_recognised_device,
    _normalize_description,
    classify_text,
)
from app.services.pdf_ingestion import Document, Page
from app.services.symbol_registry import AliasResolver

try:
    import cv2
except Exception:  # pragma: no cover
    cv2 = None

logger = logging.getLogger(__name__)

# --- tuning constants ----------------------------------------------------- #
_INK_LEVEL = 200          # grayscale value below which a pixel counts as ink
_MIN_SIDE = 6             # px; smallest acceptable template side
_MIN_STD = 8.0            # grayscale std below which a crop is "blank"/flat
_MIN_COMP_AREA = 6        # px; ignore speckle components
_MAX_COMPONENTS = 40      # trimmed crop with more blobs than this = noise
_SYM_STRIP_FACTOR = 3.0   # symbol search width = this × row height (fallback)
_PAD = 2                  # px padding around a cropped symbol
_SCALES = (0.85, 1.0, 1.18)   # multi-scale matching
_NMS_IOU = 0.30           # IoU above which two detections are duplicates
_PEAK_LIMIT = 300         # max peaks per (template, scale, page)
_MAX_TEMPLATES = 60       # safety cap on distinct templates

# --- adaptive per-family match thresholds --------------------------------- #
# One configuration table: canonical class name -> NCC acceptance threshold.
# The global ``settings.template_match_threshold`` (0.72) is the default and the
# strict value for letterform / text-prone families (a low-complexity glyph such
# as the "S" switch tag correlates with text, so it must stay high). Circular /
# triangular device glyphs are far less text-like; page filtering already removed
# the text-heavy sheets that forced the strict global value, so these families
# use a lower threshold to recover genuine matches (e.g. the data-outlet glyph
# whose best on-plan NCC is ~0.686, just under the old 0.72 cutoff).
#
# The matching loop never hardcodes symbol names — it only calls
# ``_threshold_for(name, default)``; every family lives in this table alone.
_FAMILY_MATCH_THRESHOLDS: dict[str, float] = {
    # letterform / text-prone — keep strict
    "switch": 0.72,
    "GFCI": 0.72,
    "panel": 0.72,
    "time clock": 0.72,
    # Circular / triangular glyphs with a MEASURED sub-0.72 threshold miss are
    # relaxed to 0.68 (e.g. the data-outlet glyph whose best on-plan NCC is
    # ~0.686). Only families where 0.68 recovers real detections without runaway
    # false positives are listed here.
    "data outlet": 0.68,
    "smoke detector": 0.68,
    "junction box": 0.68,
    # NB: duplex outlet, telephone outlet and occupancy sensor are intentionally
    # NOT relaxed — at 0.68 their low-discriminability templates inflate false
    # positives (North Face duplex reached ~45 vs an expected ~36). They stay at
    # the strict default (0.72) via the fallback in _threshold_for().
}


def _threshold_for(name: str, default: float) -> float:
    """Acceptance threshold for a template family, falling back to ``default``
    (the global setting) for any family not listed in the table."""
    return _FAMILY_MATCH_THRESHOLDS.get(name, default)

# --- template-quality validation (Stage 4a) ------------------------------- #
# Measurable image-property gates applied to every extracted template *before*
# it reaches cv2.matchTemplate. The goal is to drop crops that are not
# discriminative electrical symbols — text/letters, table borders/rules, leader
# lines, framed labels, tiny glyphs, blank crops and noisy/solid blobs — so the
# matcher never spends a pass on a template that can only produce false hits.
#
# Design principle: PRECISION-FIRST. Rejecting a genuine symbol deletes real
# detections, whereas letting a weak template through only adds hits that the
# existing threshold/NMS partially absorb. Every gate is therefore set where it
# fires only on measurably-unambiguous junk. Thresholds are DPI-agnostic because
# templates are always extracted at a single fixed render scale.
_V_MIN_SIDE = 12          # px; a template thinner than this on any side is a tiny glyph
_V_MIN_AREA = 170         # px²; minimum crop area (e.g. an 11×10 speaker = 110)
_V_MIN_INK = 0.06         # <6% ink → blank / near-empty crop
_V_MAX_INK = 0.55         # >55% ink → solid/over-dense blob (letterform or noise fill)
_V_MAX_ASPECT = 1.80      # wider than this → text strip / rule / leader line
_V_MIN_EXTENT = 0.14      # ink/bbox below this → a thin diagonal leader or rule
_V_MAX_BORDER = 0.15      # >15% of ink sitting on the crop's 1-px frame → a border/rule
_V_CIRC_BLOB = 0.86       # circularity ≥ this AND …
_V_SOLID_BLOB = 0.95      # … solidity ≥ this AND no internal holes → featureless disk
_V_OCR_CONF = 70.0        # OCR confidence above which an alnum token is trusted as text
_V_MIN_SYMBOL = 0.10      # final catch-all: symbol_likelihood floor

# --- symbol-extraction geometry ------------------------------------------- #
_ROW_Y_PAD = 0.75         # search region vertical pad = this × row text height
_LINE_THIN = 0.14         # a rule/border is thinner than this × its region side
_LINE_SPAN = 0.85         # …and spans at least this fraction of the region side
_DIAG_SPAN = 0.55         # a leader line spans ≥ this fraction of the region…
_DIAG_FILL = 0.16         # …while filling ≤ this fraction of its own bbox…
_DIAG_HULL = 0.35         # …and its convex hull covers ≤ this fraction of its
                          # bbox — a thin stroke's hull is slim, whereas a hollow
                          # but genuinely 2-D glyph (open ring / circle-with-cross,
                          # i.e. a light fixture) has a hull that ≈ fills its bbox
_WORD_OVERLAP = 0.25      # component dropped if this fraction overlaps a word box
_SYM_PAD = 3              # px of context kept around the extracted symbol
# Table cell-ruling rejection. Rasterised consultant legends (Sufi / 32d04) draw
# the symbol key as a BORDERED table; the horizontal + vertical cell rules form
# large connected components that survive every other filter and, being anchored
# at the description column, hijack cluster selection into a full-row strip. Such
# a component is identified geometrically: it is sparse line-work (low fill) that
# spans the search region edge-to-edge in a dimension. The search region is
# padded to ~2.5× the text-row height, so a genuine symbol glyph can never reach
# BOTH opposite padded edges — a component that does is the table ruling, not the
# symbol. (No-op for legends drawn without cell borders, e.g. North Face.)
_GRID_EDGE_TOL = 2        # px slack when testing whether a component touches an edge
_GRID_FILL = 0.35         # a spanning component this sparse is line-work, not a glyph

# --- OCR recovery for raster legends -------------------------------------- #
# Some consultant legends are rasterised (scanned / flattened), so the PDF has
# no embedded word boxes and template extraction cannot localise the symbol
# rows. When (and ONLY when) a legend page has zero embedded word boxes, OCR is
# run once on that single page to synthesise word boxes in the same format the
# embedded path produces. OCR is lazy (never runs otherwise), scoped to the
# legend page (never the whole PDF, never drawing pages), and cached by page
# content hash so a page is recognised at most once.
_OCR_MIN_CONF = 0.30      # drop OCR tokens below this confidence (junk detections)
_OCR_WORDS_CACHE: dict[str, list] = {}
_OCR_CACHE_MAX = 64
# Orientation-recovery cache: page-sha -> (rotation_k, words). Separate from the
# 0°-only _OCR_WORDS_CACHE so their value shapes never collide.
_LEGEND_OCR_CACHE: dict[str, tuple] = {}


def _to_gray(img: np.ndarray) -> np.ndarray:
    return cv2.cvtColor(img, cv2.COLOR_RGB2GRAY)



def _ocr_words_px(
    page: Page, gray: np.ndarray
) -> list[tuple[float, float, float, float, str]]:
    """Synthetic legend word boxes recovered by OCR (lazy, cached).

    Called ONLY when a legend page has no embedded word boxes. Runs OCR once on
    the legend page raster and returns boxes as ``(x0, y0, x1, y1, text)`` in
    *image pixels* — byte-for-byte the same shape ``_words_px`` returns — so the
    template extractor downstream cannot tell OCR boxes from embedded ones.

    OCR boxes are already in the rendered-raster frame (OCR reads ``page.image``,
    the same raster ``gray`` is derived from), so no render-rotation transform is
    applied — unlike the embedded path, whose boxes live in unrotated PDF points.

    Returns ``[]`` (and logs) when no OCR backend is available or OCR yields
    nothing, so the caller degrades to the previous 0-templates behaviour.
    """
    sha = page.sha or ""
    if sha and sha in _OCR_WORDS_CACHE:
        cached = _OCR_WORDS_CACHE[sha]
        logger.info(
            "template build | OCR recovery: %d cached synthetic word box(es) "
            "for legend page %d", len(cached), page.number,
        )
        return list(cached)

    # OCR MUST NEVER block the request: the ENTIRE OCR interaction — backend
    # init and recognition — runs in a worker thread with a hard wall-clock
    # budget. On timeout the thread is abandoned (daemon) and we return empty so
    # the pipeline continues — it never hangs, even on a slow first-call load.
    from app.config import get_settings
    from app.services import ocr_engine

    timeout = get_settings().ocr_timeout_seconds
    try:
        tokens = ocr_engine.ocr_image_with_timeout(page.image, timeout)
    except Exception:
        logger.info(
            "template build | OCR recovery raised on legend page %d — "
            "no synthetic word boxes", page.number, exc_info=False,
        )
        return []
    if tokens is None:
        logger.warning(
            "template build | OCR timeout after %ss on legend page %d — "
            "continuing with 0 synthetic word boxes", timeout, page.number,
        )
        return []
    if not tokens:
        logger.info(
            "template build | OCR recovery: no text recovered on legend page %d",
            page.number,
        )
        return []

    H, W = gray.shape[:2]
    out: list[tuple[float, float, float, float, str]] = []
    for t in tokens:
        text = str(t.get("text", "")).strip()
        if not text:
            continue
        try:
            if float(t.get("confidence", 0.0)) < _OCR_MIN_CONF:
                continue
            bx, by, bw, bh = (float(v) for v in t.get("bbox", [0, 0, 0, 0]))
        except (TypeError, ValueError):
            continue
        x0, y0, x1, y1 = bx, by, bx + bw, by + bh
        x0, x1 = max(0.0, min(x0, W)), max(0.0, min(x1, W))
        y0, y1 = max(0.0, min(y0, H)), max(0.0, min(y1, H))
        if x1 - x0 < 1 or y1 - y0 < 1:
            continue
        out.append((x0, y0, x1, y1, text))

    if sha:
        if len(_OCR_WORDS_CACHE) >= _OCR_CACHE_MAX:
            _OCR_WORDS_CACHE.clear()
        _OCR_WORDS_CACHE[sha] = list(out)
    # Backend is already resolved by the worker, so this reads a cached value
    # (no initialisation) on the request thread.
    try:
        from app.services import ocr_engine
        backend = ocr_engine.active_backend()
    except Exception:
        backend = "?"
    logger.info(
        "template build | OCR recovery: %d synthetic word box(es) generated on "
        "legend page %d (backend=%s)",
        len(out), page.number, backend,
    )
    return out


def _binary_ink(gray: np.ndarray) -> np.ndarray:
    """Binary ink mask (1 = dark/ink) via Otsu, with a fixed-threshold fallback."""
    try:
        _thr, b = cv2.threshold(
            gray, 0, 1, cv2.THRESH_BINARY_INV | cv2.THRESH_OTSU
        )
        return b.astype(np.uint8)
    except Exception:
        return (gray < _INK_LEVEL).astype(np.uint8)


def _rotate_box(rot: int, x0, y0, x1, y1, s: float, W: int, H: int):
    """Map an unrotated PDF-point word box to *sorted* pixel coordinates in the
    rendered raster, for a page rendered with the given rotation (0/90/180/270).

    PyMuPDF renders a page with its ``/Rotate`` applied, but ``get_text('words')``
    returns boxes in the *unrotated* coordinate frame. On a rotated sheet the two
    frames disagree, so multiplying raw word coordinates by the render scale
    lands every box in the wrong place — which is exactly why templates used to
    capture leader lines, sideways text and neighbouring table headers instead
    of the legend glyph. Applying the render rotation here re-aligns them."""
    def pt(px, py):
        if rot == 0:
            return px * s, py * s
        if rot == 90:
            return W - py * s, px * s
        if rot == 180:
            return W - px * s, H - py * s
        return py * s, H - px * s                     # 270
    ax0, ay0 = pt(x0, y0)
    ax1, ay1 = pt(x1, y1)
    return (min(ax0, ax1), min(ay0, ay1), max(ax0, ax1), max(ay0, ay1))


def _pick_rotation(page: Page, gray: np.ndarray) -> int:
    """Choose the render rotation (0/90/180/270) that aligns the embedded word
    boxes with the raster, by maximising dark-ink coverage under the transformed
    boxes: only the correct rotation puts every word box on top of real text."""
    H, W = gray.shape[:2]
    s = page.scale or 1.0
    words = [w for w in (page.words or []) if str(w[4]).strip()]
    if not words:
        return 0
    best_rot, best_cov = 0, -1.0
    for rot in (0, 90, 180, 270):
        tot = 0.0
        n = 0
        for w in words:
            bx0, by0, bx1, by1 = _rotate_box(rot, w[0], w[1], w[2], w[3], s, W, H)
            ix0, iy0 = int(max(0, bx0)), int(max(0, by0))
            ix1, iy1 = int(min(W, bx1)), int(min(H, by1))
            n += 1
            if ix1 - ix0 < 2 or iy1 - iy0 < 2:
                continue
            tot += float((gray[iy0:iy1, ix0:ix1] < 128).mean())
        cov = tot / max(1, n)
        if cov > best_cov:
            best_cov, best_rot = cov, rot
    logger.info(
        "template build | page rotation resolved to %d° (word/raster ink "
        "coverage %.3f)", best_rot, best_cov,
    )
    return best_rot


def _tokens_to_words(tokens, gray: np.ndarray):
    """OCR tokens → ``(x0,y0,x1,y1,text)`` word boxes (same filtering as the
    single-orientation OCR path: confidence gate + clamp to the raster)."""
    H, W = gray.shape[:2]
    out: list[tuple[float, float, float, float, str]] = []
    for t in tokens or []:
        text = str(t.get("text", "")).strip()
        if not text:
            continue
        try:
            if float(t.get("confidence", 0.0)) < _OCR_MIN_CONF:
                continue
            bx, by, bw, bh = (float(v) for v in t.get("bbox", [0, 0, 0, 0]))
        except (TypeError, ValueError):
            continue
        x0, y0, x1, y1 = bx, by, bx + bw, by + bh
        x0, x1 = max(0.0, min(x0, W)), max(0.0, min(x1, W))
        y0, y1 = max(0.0, min(y0, H)), max(0.0, min(y1, H))
        if x1 - x0 < 1 or y1 - y0 < 1:
            continue
        out.append((x0, y0, x1, y1, text))
    return out


def _median_word_h(words) -> float:
    hs = sorted(w[3] - w[1] for w in words if w[3] > w[1])
    return hs[len(hs) // 2] if hs else 10.0


def _legend_device_score(words) -> tuple[int, int, int]:
    """Score a set of legend word boxes by DEVICE RECOGNITION (not OCR conf):
    ``(score, recognised_device_rows, canonical_classes)`` where
    ``score = rows*100 + classes*1000`` (Step 3)."""
    if not words:
        return 0, 0, 0
    rows = _cluster_rows(words, _median_word_h(words))
    dev = [r for r in rows if _is_recognised_device(r["text"])]
    canon = {classify_text(r["text"]) for r in dev} - {None}
    return len(dev) * 100 + len(canon) * 1000, len(dev), len(canon)


def _rotate_rgb(img: np.ndarray, k: int) -> np.ndarray:
    """Rotate an image by k*90° clockwise: 0=none, 1=90°CW, 2=180°, 3=270°CW."""
    if k == 0:
        return img
    op = {1: cv2.ROTATE_90_CLOCKWISE, 2: cv2.ROTATE_180,
          3: cv2.ROTATE_90_COUNTERCLOCKWISE}[k]
    return cv2.rotate(img, op)


def _render_legend_hi(pdf_path: str, page_index: int, dpi: int):
    """Re-render ONLY the legend page at ``dpi`` for OCR. Returns RGB or None."""
    try:
        import fitz

        d = fitz.open(pdf_path)
        try:
            z = dpi / 72.0
            pix = d[page_index].get_pixmap(matrix=fitz.Matrix(z, z), alpha=False)
            img = np.frombuffer(pix.samples, dtype=np.uint8).reshape(
                pix.height, pix.width, pix.n
            )
            if pix.n == 4:
                img = img[:, :, :3]
            return np.ascontiguousarray(img)
        finally:
            d.close()
    except Exception:
        return None


def _recover_legend_ocr(page: Page, gray0: np.ndarray, pdf_path: str | None = None):
    """Orientation- & resolution-aware OCR recovery for a RASTER legend.

    Sprint-4: many consultants flatten the legend as a raster, draw the sheet
    rotated, AND the standard render DPI under-samples the small legend text — so
    OCR at 0° reads garbage → 0 device rows → 0 templates → fallback bank. This:
      1. re-renders ONLY the legend page at ``legend_ocr_dpi`` (raster prep);
      2. evaluates all 4 orientations, scoring each by recognised device rows +
         canonical classes (Step 3) — never OCR confidence alone;
      3. returns the best-oriented hi-DPI ``(gray, words)`` plus the ``ratio`` to
         downscale extracted crops back to the render-DPI scale (so matching is
         unaffected). Downstream extraction logic is UNCHANGED.

    OCR engine (Step 5, legend-only): PaddleOCR unless it exceeds the configured
    timeout, then Tesseract for this legend page. Normal drawing OCR is untouched.
    Returns ``(gray0, [], 1.0)`` when no orientation yields text.
    """
    if cv2 is None:
        return gray0, [], 1.0
    from app.config import get_settings
    from app.services import ocr_engine

    st = get_settings()
    timeout = st.ocr_timeout_seconds
    prod_dpi = st.render_dpi or 200
    leg_dpi = getattr(st, "legend_ocr_dpi", prod_dpi) or prod_dpi

    # Hi-DPI legend raster (legend page only). Fall back to the existing raster
    # if we cannot re-render (no path) — recovery still runs, just at render DPI.
    hi = _render_legend_hi(pdf_path, page.index, leg_dpi) if pdf_path else None
    if hi is None:
        hi, leg_dpi = page.image, prod_dpi
    ratio = float(prod_dpi) / float(leg_dpi)     # crop downscale factor (<=1.0)
    logger.info("Legend OCR | recovery raster %dx%d @ %d DPI (downscale ratio "
                "%.3f) for legend page %d", hi.shape[1], hi.shape[0], leg_dpi,
                ratio, page.number)

    # --- decide the legend OCR engine once (Step 5) --------------------------
    t0 = time.perf_counter()
    probe = ocr_engine.ocr_image_with_timeout(hi, timeout)       # PaddleOCR @0°
    probe_ms = (time.perf_counter() - t0) * 1000.0
    if probe is None:
        if ocr_engine._tesseract_available():
            engine = "tesseract"
            logger.warning(
                "Legend OCR | PaddleOCR exceeded %ss budget on legend page %d "
                "(%.0f ms) — Tesseract fallback for this legend",
                timeout, page.number, probe_ms,
            )
        else:
            logger.info("Legend OCR | PaddleOCR timed out and no Tesseract; "
                        "0 word boxes for legend page %d", page.number)
            return gray0, [], 1.0
    else:
        engine = "paddle"
        logger.info("Legend OCR | PaddleOCR responded in %.0f ms on legend page %d",
                    probe_ms, page.number)

    def _ocr(eng: str, img: np.ndarray, k: int):
        if eng == "paddle":
            if k == 0 and probe is not None:
                return probe
            return ocr_engine.ocr_image_with_timeout(img, timeout) or []
        return ocr_engine._run_tesseract(img)

    # --- evaluate all four orientations (Step 2-3) ---------------------------
    def _eval_engine(eng: str):
        best_e = None   # (score, k, gray, words)
        for k in (0, 1, 2, 3):
            label = {0: "0", 1: "90CW", 2: "180", 3: "270CW"}[k]
            rimg = _rotate_rgb(hi, k)
            rgray = _to_gray(rimg)
            try:
                toks = _ocr(eng, rimg, k) or []
            except Exception:
                toks = []
            words = _tokens_to_words(toks, rgray)
            score, rows, canon = _legend_device_score(words)
            logger.info(
                "Legend OCR | engine=%-9s orientation=%-5s boxes=%d "
                "recognised_rows=%d canonical=%d score=%d",
                eng, label, len(words), rows, canon, score,
            )
            if best_e is None or score > best_e[0]:
                best_e = (score, k, rgray, words)
        return best_e

    best = _eval_engine(engine)
    # Engine rescue: the primary engine recovered NO recognised device rows in
    # any orientation. This happens when PaddleOCR is broken / unavailable and
    # returns empty output *without timing out* (so the timeout-based Tesseract
    # fallback above never fired). Fall through to Tesseract so the raster legend
    # is still recovered. Guarded on best score == 0, so a primary engine that
    # found anything is never second-guessed — reference behaviour is unchanged.
    if best[0] == 0 and engine == "paddle" and ocr_engine._tesseract_available():
        logger.warning(
            "Legend OCR | primary engine recovered 0 device rows on legend page "
            "%d — retrying with Tesseract", page.number,
        )
        alt = _eval_engine("tesseract")
        if alt[0] > best[0]:
            best, engine = alt, "tesseract"

    _, bk, bgray, bwords = best
    logger.info("Legend OCR | SELECTED orientation=%s (engine=%s, %d word box(es), "
                "score=%d, %d DPI) for legend page %d",
                {0: "0", 1: "90CW", 2: "180", 3: "270CW"}[bk], engine,
                len(bwords), best[0], leg_dpi, page.number)
    return bgray, bwords, ratio


def _words_px(
    page: Page, gray: np.ndarray
) -> list[tuple[float, float, float, float, str]]:
    """Legend word boxes in *image pixels*, corrected for the page render
    rotation so they line up with the rendered raster."""
    rot = _pick_rotation(page, gray)
    s = page.scale or 1.0
    H, W = gray.shape[:2]
    out: list[tuple[float, float, float, float, str]] = []
    for w in page.words or []:
        try:
            x0, y0, x1, y1, text = w[0], w[1], w[2], w[3], w[4]
        except Exception:
            continue
        t = str(text).strip()
        if not t or x1 <= x0 or y1 <= y0:
            continue
        bx0, by0, bx1, by1 = _rotate_box(rot, x0, y0, x1, y1, s, W, H)
        if bx1 - bx0 < 1 or by1 - by0 < 1:
            continue
        out.append((bx0, by0, bx1, by1, t))
    return out


def _cluster_rows(words: list, med_h: float) -> list[dict]:
    """Group word boxes into rows by vertical proximity (image geometry, not H/n)."""
    if not words:
        return []
    tol = max(3.0, 0.6 * med_h)
    ws = sorted(words, key=lambda w: ((w[1] + w[3]) / 2.0, w[0]))
    rows: list[dict] = []
    cur: list = [ws[0]]
    csum = (ws[0][1] + ws[0][3]) / 2.0
    for w in ws[1:]:
        yc = (w[1] + w[3]) / 2.0
        if abs(yc - csum / len(cur)) <= tol:
            cur.append(w)
            csum += yc
        else:
            rows.append(_mk_row(cur))
            cur = [w]
            csum = yc
    rows.append(_mk_row(cur))
    return rows


def _mk_row(cur: list) -> dict:
    ws = sorted(cur, key=lambda w: w[0])
    return {
        "x0": min(w[0] for w in ws),
        "y0": min(w[1] for w in ws),
        "x1": max(w[2] for w in ws),
        "y1": max(w[3] for w in ws),
        "words": ws,
        "text": " ".join(w[4] for w in ws),
    }


# A vertical table ruling spans many rows: this many median text heights of
# uninterrupted ink. Measured on a raster legend the borders run 606px at med_h 10
# (~60x), and a legend glyph is at most ~3 text heights tall, so this sits well
# above any symbol stroke while still admitting a SHORT legend — a six-row table's
# border is only ~7 text heights, and demanding more would silently push small
# ruled legends onto the weaker header-gap estimate.
_RULING_MIN_FACTOR = 6.0
# A ruling belongs to THIS table only if it starts at the header line. Measured: the
# legend borders all start at y=577, the fixture-schedule borders below at y>=1206.
_RULING_START_FACTOR = 2.0


def _vertical_rulings(ink: np.ndarray, y_top: float, med_h: float) -> list[dict]:
    """This table's vertical ruling lines, left to right, as ``{x, y_end}``.

    A ruled legend states its own column boundaries, so they are read rather than
    estimated. Mirroring the SYMBOL-to-DESCRIPTION header gap instead (the previous
    rule) overshot badly on a measured raster legend: it produced a 424px symbol
    band where the ruled cell is 104px, reaching left into the neighbouring panel
    schedule so that a crop of the number "12" became a symbol template.

    ``y_end`` is where the ruling stops, which is where the table stops — the sheet
    carries further tables below the legend, and without a bottom edge their rows
    are read as legend rows whose "symbols" are slices of ruling and text.
    """
    if ink is None or med_h <= 0:
        return []
    y0 = int(max(0, y_top))
    sub = (ink[y0:, :] > 0)
    if sub.size == 0 or sub.shape[0] < 8:
        return []
    length = int(min(max(8, _RULING_MIN_FACTOR * med_h), sub.shape[0]))
    # Erosion is only a cheap prefilter for "this column contains a long vertical
    # run"; the run itself is then measured exactly, because the kernel anchor
    # offsets its survivors and the table's bottom edge must be exact.
    cols = np.flatnonzero(
        cv2.erode(sub.astype(np.uint8), np.ones((length, 1), np.uint8)).any(axis=0)
    )
    if cols.size == 0:
        return []
    groups: list[list[int]] = []
    for x in cols:
        if groups and int(x) - groups[-1][-1] <= 3:
            groups[-1].append(int(x))
        else:
            groups.append([int(x)])

    start_tol = _RULING_START_FACTOR * med_h
    out: list[dict] = []
    for g in groups:
        col = sub[:, max(0, g[0] - 1):g[-1] + 2].any(axis=1)
        edges = np.flatnonzero(
            np.diff(np.concatenate(([0], col.view(np.int8), [0])))
        ).reshape(-1, 2)
        runs = [(int(a), int(b)) for a, b in edges if b - a >= length]
        if not runs:
            continue
        a, b = runs[0]                      # the run that starts at the header line
        if a > start_tol:
            continue
        out.append({"x": float(sum(g)) / len(g), "y_end": float(y0 + b)})
    return out


# A column gutter is this many median text heights wide. Inter-word spacing inside
# a description is well under one text height; a gutter between the legend table and
# whatever sits beside it is several. Measured on a raster legend: widest gap inside
# the description column 15px, table-to-title-block gutter 96px, med_h 10px.
_GUTTER_FACTOR = 3.0


def _table_right_edge(words: list, desc_x: float, y_top: float) -> float | None:
    """Where the legend table stops on the right, or ``None`` if it never stops.

    The last column block has no next block to bound it, so without this it would
    run to the sheet edge and swallow whatever is printed beside the legend — on a
    measured raster legend that is the title block, whose address and sheet-title
    text then clustered into 13 phantom "legend rows". The boundary is the first
    whitespace gutter right of the description column, so it is read off the sheet
    rather than assumed; when there is no gutter the table genuinely does extend to
    the edge and ``None`` keeps the block unbounded."""
    body = [w for w in words
            if (w[1] + w[3]) / 2.0 >= y_top - 5 and w[2] > desc_x and w[3] > w[1]]
    if not body:
        return None
    heights = sorted(w[3] - w[1] for w in body)
    med_h = heights[len(heights) // 2]
    if med_h <= 0:
        return None
    min_gutter = _GUTTER_FACTOR * med_h
    cursor = float(desc_x)
    for x0, x1 in sorted((max(float(desc_x), float(w[0])), float(w[2]))
                         for w in body):
        if x0 - cursor >= min_gutter:
            return cursor
        cursor = max(cursor, x1)
    return None


def _legend_table_blocks(words: list, ink: np.ndarray | None = None) -> list[dict]:
    """Every ``SYMBOL | DESCRIPTION`` column group on the legend sheet.

    A legend is not necessarily one pair of columns. Measured on a real raster
    legend, the sheet carries TWO groups side by side — a LIGHTING half and a POWER
    half — with headers at::

        SYMBOL       x = 2935      x = 3475
        DESCRIPTION  x = 3151      x = 3725

    The single-pair model took the FIRST of each header and produced one band
    ``2719..3151``. That band is ~4x wider than the real symbol column (it reaches
    left into the panel schedule), and the whole second group lies outside it, so
    half the legend's symbols were unreachable. Worse, ``_extract_symbol`` widens
    the band to ``max(first_word_x, desc_x)``, so a row belonging to the SECOND
    group extended its search across the FIRST group's description text — which is
    how a crop of the words "LIGHT FIXTURE" became a symbol template.

    Each returned block is
    ``{sym_left, sym_right, desc_x, block_right, bbox, evidence}`` in image pixels.
    Blocks are ordered left to right and never overlap: one block's symbol region
    cannot reach into the next block. Geometry only — no coordinate, page size or
    block count is assumed.
    """
    heads_sym: list[tuple] = []
    heads_desc: list[tuple] = []
    for (x0, y0, x1, y1, t) in words:
        u = t.upper().strip(" :.")
        if u == "SYMBOL":
            heads_sym.append((x0, y0, x1, y1))
        elif u == "DESCRIPTION":
            heads_desc.append((x0, y0, x1, y1))
    if not heads_sym or not heads_desc:
        return []

    # Pair each SYMBOL header with the nearest DESCRIPTION header to its RIGHT on
    # the same header line. Same-line is judged against the header's own height, so
    # it scales with the sheet instead of assuming a pixel tolerance.
    pairs: list[tuple[tuple, tuple]] = []
    used: set[int] = set()
    for sh in sorted(heads_sym, key=lambda h: h[0]):
        sh_h = max(1.0, sh[3] - sh[1])
        best_i, best_dx = None, None
        for i, dh in enumerate(heads_desc):
            if i in used or dh[0] <= sh[0]:
                continue
            if abs(dh[1] - sh[1]) > 1.5 * sh_h:      # not the same header row
                continue
            dx = dh[0] - sh[0]
            if best_dx is None or dx < best_dx:
                best_i, best_dx = i, dx
        if best_i is not None:
            used.add(best_i)
            pairs.append((sh, heads_desc[best_i]))
    if not pairs:
        return []

    heights = sorted(w[3] - w[1] for w in words if w[3] > w[1])
    med_h = heights[len(heights) // 2] if heights else 10.0
    y_hdr = min(float(max(sh[3], dh[3])) for sh, dh in pairs)
    rulings = _vertical_rulings(ink, y_hdr, med_h) if ink is not None else []

    blocks: list[dict] = []
    for idx, (sh, dh) in enumerate(pairs):
        desc_x = float(dh[0])
        # The symbol region ends where the description column begins. A small
        # geometry-derived tolerance (a fraction of the header height) absorbs
        # rasterisation jitter without admitting a character of description text.
        tol = 0.25 * max(1.0, float(dh[3] - dh[1]))
        floor_x = blocks[-1]["desc_x"] if blocks else 0.0
        # Preferred: the ruled cell around the SYMBOL header — the table's own
        # statement of where the symbol column starts and ends.
        left_rule = [r for r in rulings if floor_x <= r["x"] < float(sh[0])]
        lr = max(left_rule, key=lambda r: r["x"]) if left_rule else None
        # The cell's right border is the next ruling right of its LEFT border — not
        # the next one right of the header TEXT, which overflows its own cell on a
        # narrow column and would leave the border unfindable.
        right_rule = ([r for r in rulings if lr["x"] < r["x"] <= desc_x - tol]
                      if lr is not None else [])
        source = "vertical ruling"
        y_bottom = float("inf")
        if lr is not None and right_rule:
            rr = min(right_rule, key=lambda r: r["x"])
            sym_left, sym_right = lr["x"], rr["x"]
            # The table ends where its own borders end.
            y_bottom = max(lr["y_end"], rr["y_end"])
        else:
            # Unruled legend: mirror the header gap to the left of SYMBOL so a wide
            # glyph is still inside the band, clamped so it cannot cross the
            # previous block's description column.
            source = "header gap (no ruling found)"
            sym_left = max(floor_x, float(sh[0]) - (desc_x - float(sh[0])))
            sym_right = desc_x - tol
        sym_left = max(0.0, sym_left)
        sym_right = max(sym_left + 1.0, sym_right)
        blocks.append({
            "sym_left": sym_left, "sym_right": sym_right, "desc_x": desc_x,
            "block_right": float("inf"),      # resolved below, once all are known
            "y_top": float(max(sh[3], dh[3])), "y_bottom": y_bottom,
            "bounds_source": source,
            "evidence": (f"SYMBOL header x={sh[0]:.0f}, DESCRIPTION header "
                         f"x={desc_x:.0f}, bounds from {source}, "
                         f"tolerance {tol:.1f}px"),
        })
    # A block's row partition ends where the NEXT block's symbol region begins. Using
    # the next SYMBOL header instead leaves the two ranges overlapping, and a word in
    # the overlap is then claimed by both blocks — the same row extracted twice.
    for i, b in enumerate(blocks[:-1]):
        b["block_right"] = blocks[i + 1]["sym_left"]

    # Bound the rightmost block on measured evidence instead of the sheet edge.
    last = blocks[-1]
    border = [r["x"] for r in rulings if r["x"] > last["desc_x"]]
    edge = min(border) if border else _table_right_edge(
        words, last["desc_x"], last["y_top"])
    if edge is not None and edge > last["desc_x"]:
        last["block_right"] = edge
        last["evidence"] += (
            f", table right edge x={edge:.0f} "
            f"({'ruling' if border else 'whitespace gutter'})")
    logger.info("legend table | discovered %d column block(s): %s",
                len(blocks),
                [{k: round(b[k], 1) for k in
                  ("sym_left", "sym_right", "desc_x", "y_top", "y_bottom")}
                 for b in blocks])
    return blocks


def _block_for_row(blocks: list[dict], row: dict) -> dict | None:
    """The column block a legend row belongs to.

    Assignment is by the row's own left edge, so a row in the second group uses the
    second group's symbol region and can never borrow pixels from the first."""
    if not blocks:
        return None
    rw = row.get("words") or []
    x = float(rw[0][0]) if rw else float(row.get("x0", 0.0))
    chosen = None
    for b in blocks:
        if x >= b["sym_left"] and x < b["block_right"]:
            chosen = b
    return chosen or blocks[0]


def _legend_table_region(words: list) -> tuple[float, float, float] | None:
    """Locate the legend symbol table on a (possibly mixed) legend sheet.

    Returns ``(sym_left, desc_x, y_top)`` in image pixels — the left edge of the
    symbol column, the x where the description column starts, and the y below
    which the table body lives — or ``None`` when no table can be found.

    Prefers the ``SYMBOL`` / ``DESCRIPTION`` column headers; otherwise falls back
    to the dominant left-aligned column of recognised-device descriptions.
    Restricting extraction to this band is what stops the builder mining
    device-like phrases out of schematic diagrams elsewhere on the sheet."""
    # Header-driven path: delegate to block discovery and report the FIRST block,
    # so this function's long-standing (sym_left, desc_x, y_top) contract and every
    # existing caller are unchanged. Callers that need all blocks use
    # ``_legend_table_blocks``.
    blocks = _legend_table_blocks(words)
    if blocks:
        b = blocks[0]
        return (b["sym_left"], b["desc_x"], b["y_top"])
    # A DESCRIPTION header with no SYMBOL header beside it: keep the original
    # single-header behaviour.
    desc = None
    for (x0, y0, x1, y1, t) in words:
        if t.upper().strip(" :.") == "DESCRIPTION" and desc is None:
            desc = (x0, y0, x1, y1)
    if desc is not None:
        desc_x = desc[0]
        return (max(0.0, desc_x - 4.0 * (desc[3] - desc[1])), desc_x, desc[3])

    # Fallback: find the description column by x-alignment of device rows.
    xs = [w[0] for w in words if _is_recognised_device(w[4])]
    if not xs:
        return None
    xs.sort()
    # bucket left-edges into ~8px bins; the table column is the fullest bin.
    bins: dict[int, list[float]] = {}
    for x in xs:
        bins.setdefault(int(x // 8), []).append(x)
    key = max(bins, key=lambda k: len(bins[k]))
    if len(bins[key]) < 4:                              # no real column
        return None
    col = bins[key]
    desc_x = sum(col) / len(col)
    ys = [w[1] for w in words if abs(w[0] - desc_x) <= 12 and _is_recognised_device(w[4])]
    y_top = min(ys) if ys else 0.0
    heights = sorted(w[3] - w[1] for w in words if w[3] > w[1])
    med_h = heights[len(heights) // 2] if heights else 10.0
    return (max(0.0, desc_x - _SYM_STRIP_FACTOR * med_h), desc_x, y_top)


def _overlaps_word(
    bx0: float, by0: float, bx1: float, by1: float, words: list
) -> bool:
    """True when box ``(bx0,by0,bx1,by1)`` (image px) overlaps a word box by more
    than ``_WORD_OVERLAP`` of its own area — i.e. the component *is* text."""
    barea = max(1.0, (bx1 - bx0) * (by1 - by0))
    for (wx0, wy0, wx1, wy1, _t) in words:
        ix0, iy0 = max(bx0, wx0), max(by0, wy0)
        ix1, iy1 = min(bx1, wx1), min(by1, wy1)
        iw, ih = ix1 - ix0, iy1 - iy0
        if iw > 0 and ih > 0 and (iw * ih) / barea >= _WORD_OVERLAP:
            return True
    return False


def _filter_components(
    ink_sub: np.ndarray,
    region_xy: tuple[int, int],
    words: list,
    rejects: list[dict],
) -> list[tuple[int, int, int, int, int]]:
    """Return the surviving symbol components of a search region.

    Requirement 3 — a component is rejected when it: is speckle; overlaps an OCR
    word box (it is text); is a mostly-horizontal or mostly-vertical rule /
    border; is a long thin diagonal leader line; or touches the region border
    (the table's own ruling). Each rejection is recorded in ``rejects`` with its
    reason, area, bbox and aspect ratio."""
    xoff, yoff = region_xy
    sh, sw = ink_sub.shape[:2]
    n, _lab, stats, _cent = cv2.connectedComponentsWithStats(ink_sub, connectivity=8)
    kept: list[tuple[int, int, int, int, int]] = []
    for i in range(1, n):
        x, y, w, h, area = (
            int(stats[i, 0]), int(stats[i, 1]), int(stats[i, 2]),
            int(stats[i, 3]), int(stats[i, 4]),
        )
        aspect = round(max(w, h) / float(max(1, min(w, h))), 2)
        fill = area / float(max(1, w * h))
        rec = {
            "area": area,
            "bbox": [xoff + x, yoff + y, w, h],
            "aspect_ratio": aspect,
        }

        def drop(reason: str) -> None:
            rec["reason"] = reason
            rejects.append(rec)

        if area < _MIN_COMP_AREA:
            drop("speckle")
            continue
        if _overlaps_word(xoff + x, yoff + y, xoff + x + w, yoff + y + h, words):
            drop("intersects-word-box")
            continue
        if w >= _LINE_SPAN * sw and h <= max(3, int(_LINE_THIN * sh)):
            drop("horizontal-border")
            continue
        if h >= _LINE_SPAN * sh and w <= max(3, int(_LINE_THIN * sw)):
            drop("vertical-border")
            continue
        # Table cell ruling: a sparse (low-fill) component that spans the search
        # region edge-to-edge in a dimension. The region is padded to ~2.5× the
        # text-row height, so a real symbol glyph never reaches BOTH opposite
        # padded edges; one that does — while being mostly whitespace inside its
        # bbox — is the legend table's cell border / column rule (the horizontal
        # and vertical rules meet in one connected mesh, so it is neither purely
        # horizontal nor purely vertical and slips past the two border tests
        # above). No-op for legends drawn without cell borders.
        touch_t = y <= _GRID_EDGE_TOL
        touch_b = (y + h) >= sh - _GRID_EDGE_TOL
        touch_l = x <= _GRID_EDGE_TOL
        touch_r = (x + w) >= sw - _GRID_EDGE_TOL
        if ((touch_t and touch_b) or (touch_l and touch_r)) and fill <= _GRID_FILL:
            drop("table-grid-border")
            continue
        # A leader line is a long *thin* diagonal stroke: sparse (low fill) AND
        # region-spanning. But a diagonal stroke also has a near-square *bounding
        # box* (it runs corner-to-corner) with low fill — exactly like a large
        # HOLLOW glyph such as an open ring or a circle-with-cross, i.e. the
        # standard light-fixture/luminaire symbol. Bbox span + fill alone cannot
        # tell them apart, so this test used to discard the luminaire glyph as a
        # "leader" and no light-fixture template was ever built. The convex hull
        # separates them: a thin stroke's hull is slim (small fraction of its
        # bbox), whereas a genuinely 2-D hollow glyph has a hull that ≈ fills its
        # bbox. Only drop when the hull is also slim. (Filled symbols never reach
        # here — their fill exceeds _DIAG_FILL.)
        comp = ink_sub[y:y + h, x:x + w]
        hull_extent = 1.0
        cnts, _hier = cv2.findContours(comp, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        if cnts:
            hull_area = max(cv2.contourArea(cv2.convexHull(c)) for c in cnts)
            hull_extent = hull_area / float(max(1, w * h))
        if (
            hull_extent <= _DIAG_HULL
            and max(w, h) >= _DIAG_SPAN * max(sw, sh)
            and fill <= _DIAG_FILL
            and min(w, h) > 3
        ):
            drop("diagonal-leader")
            continue
        # NB: a component is NOT rejected merely for touching the crop edge — the
        # search-region edges are artificial, not a real border, and a symbol
        # taller/wider than the description text legitimately reaches them. Real
        # table rules and the page/table border are thin lines already caught by
        # the horizontal/vertical-border tests above.
        kept.append((x, y, w, h, area))
    return kept


def _extract_symbol(
    gray: np.ndarray,
    ink: np.ndarray,
    row: dict,
    sym_left: float,
    desc_x: float,
    words: list,
    name: str,
    debug=None,
    sym_right: float | None = None,
    bbox_out: dict | None = None,
) -> np.ndarray | None:
    """Return the grayscale symbol crop for a legend row, or ``None``.

    A search region is built immediately LEFT of the row's description text
    (requirement 2); its connected components are filtered (requirement 3); the
    surviving graphical ink is unioned into the symbol bounding box
    (requirement 4). The largest component is never taken blindly (requirement
    1). Falls back to a short leading tag's word box (S / GFCI / SP …) when no
    graphical component survives."""
    H, W = ink.shape[:2]
    rw = row["words"]
    if not rw:
        return None
    rh = max(1.0, row["y1"] - row["y0"])
    first_x0 = rw[0][0]

    ys0 = int(max(0, row["y0"] - _ROW_Y_PAD * rh))
    ys1 = int(min(H, row["y1"] + _ROW_Y_PAD * rh))
    xs0 = int(max(0, sym_left))
    # Right edge is the description *column*, not the first token: a leading
    # symbol tag (SP / F / WF …) sits in the symbol column and would otherwise
    # clip the glyph it labels. The tag's own ink is dropped by the word-box
    # filter, so extending to desc_x recovers the whole glyph without the text.
    if sym_right is not None:
        # Multi-block legend: the band is bounded by THIS block's symbol column.
        # The unbounded ``max(first_x0, desc_x)`` below is what let a second-block
        # row search across the first block's description text.
        xs1 = int(min(W, max(xs0 + _MIN_SIDE, sym_right)))
    else:
        xs1 = int(min(W, max(first_x0, desc_x)))

    safe = name.replace(" ", "_").replace("/", "_")
    if debug is not None:
        debug.image(f"extract_{safe}_row.png",
                    gray[ys0:ys1, xs0:int(min(W, row["x1"]))])
        debug.image(f"extract_{safe}_search_region.png", gray[ys0:ys1, xs0:xs1])

    x_limit = float(xs1) if sym_right is not None else None
    if xs1 - xs0 < _MIN_SIDE or ys1 - ys0 < _MIN_SIDE:
        return _tag_fallback(gray, rw, rh, W, H, x_limit, bbox_out)

    ink_sub = ink[ys0:ys1, xs0:xs1]
    rejects: list[dict] = []
    kept = _filter_components(ink_sub, (xs0, ys0), words, rejects)

    if debug is not None:
        vis = cv2.cvtColor(gray[ys0:ys1, xs0:xs1], cv2.COLOR_GRAY2RGB)
        for r in rejects:
            bx, by, bw, bh = r["bbox"]
            cv2.rectangle(vis, (bx - xs0, by - ys0), (bx - xs0 + bw, by - ys0 + bh),
                          (220, 0, 0), 1)
        for (x, y, w, h, _a) in kept:
            cv2.rectangle(vis, (x, y), (x + w, y + h), (0, 170, 0), 1)
        debug.image(f"extract_{safe}_filtered_components.png", vis)

    for r in rejects:
        logger.debug(
            "  symbol %-16s REJECT %-22s area=%d bbox=%s aspect=%.2f",
            name, r["reason"], r["area"], r["bbox"], r["aspect_ratio"],
        )

    if not kept:
        logger.debug("  symbol %-16s no graphical component — tag/cell fallback",
                     name)
        # Otherwise-empty row: try the leading-tag word box, then one final
        # symbol-column cell crop. Validation (_trim_and_validate / _validate_
        # template) still runs on the result — the fallback never bypasses it.
        # NB: explicit None check — ``ndarray or x`` raises on a NumPy array.
        tag = _tag_fallback(gray, rw, rh, W, H, x_limit, bbox_out)
        if tag is not None:
            return tag
        _record_bbox(bbox_out, xs0, ys0, xs1, ys1, sym_left, sym_right, desc_x,
                     "cell_fallback")
        return gray[ys0:ys1, xs0:xs1]

    # Restrict to strokes on *this* row before clustering: a component must
    # vertically overlap the row core band, so the (slightly taller) search
    # region can never fold a neighbouring row's glyph into the symbol. A tall
    # symbol is one connected component that still overlaps the core, so it is
    # kept whole — only genuinely separate neighbour glyphs are dropped.
    cy0, cy1 = row["y0"] - ys0, row["y1"] - ys0
    on_row = [
        (x, y, w, h, a) for (x, y, w, h, a) in kept
        if min(y + h, cy1) - max(y, cy0) > 0
    ]
    if not on_row:
        logger.debug("  symbol %-16s no on-row component — tag/cell fallback", name)
        tag = _tag_fallback(gray, rw, rh, W, H, x_limit, bbox_out)
        if tag is not None:
            return tag
        _record_bbox(bbox_out, xs0, ys0, xs1, ys1, sym_left, sym_right, desc_x,
                     "cell_fallback")
        return gray[ys0:ys1, xs0:xs1]
    # A symbol is one coherent cluster of strokes, not every survivor in the
    # region: group nearby components and take the cluster closest to the
    # description text (the symbol sits immediately left of it). This avoids
    # unioning a distant stray blob into an over-wide crop, and never just
    # takes the largest component (requirement 1).
    cluster = _select_cluster(on_row, max(3.0, 0.45 * rh), (cy0, cy1))
    ux0 = min(x for x, y, w, h, a in cluster)
    uy0 = min(y for x, y, w, h, a in cluster)
    ux1 = max(x + w for x, y, w, h, a in cluster)
    uy1 = max(y + h for x, y, w, h, a in cluster)
    sel_area = sum(a for x, y, w, h, a in cluster)
    # Keep a little context around the glyph instead of cropping to the exact
    # ink bbox — a few pixels of padding stop tiny symbols being over-trimmed
    # and give normalised cross-correlation a stable background to lock onto.
    cx0 = max(0, xs0 + ux0 - _SYM_PAD)
    cy0 = max(0, ys0 + uy0 - _SYM_PAD)
    cx1 = min(W, xs0 + ux1 + _SYM_PAD)
    cy1 = min(H, ys0 + uy1 + _SYM_PAD)
    if sym_right is not None:
        # INVARIANT: the crop's right edge never reaches the description column.
        # ``_SYM_PAD`` is added for correlation context and can on its own push the
        # box past the column boundary, so clamp after padding, not before.
        if cx1 > xs1:
            logger.debug("  symbol %-16s crop x2 %d clamped to symbol column %d "
                         "(desc_x=%.0f)", name, cx1, xs1, desc_x)
        cx1 = min(cx1, xs1)
        if cx1 - cx0 < _MIN_SIDE:
            logger.debug("  symbol %-16s symbol column too narrow after clamp "
                         "(%dpx) — no crop", name, cx1 - cx0)
            return None
    _record_bbox(bbox_out, cx0, cy0, cx1, cy1, sym_left, sym_right, desc_x,
                 "components", band=(xs0, xs1))
    logger.info(
        "  symbol %-16s SELECT components=%d area=%d bbox=[%d,%d,%d,%d] "
        "aspect=%.2f pad=%d crop=%dx%d (rejected=%d)",
        name, len(cluster), sel_area, xs0 + ux0, ys0 + uy0, ux1 - ux0, uy1 - uy0,
        (ux1 - ux0) / float(max(1, uy1 - uy0)), _SYM_PAD, cx1 - cx0, cy1 - cy0,
        len(rejects),
    )
    # Adaptive crop refinement before validation/matching (identity for already-
    # clean single-glyph crops — e.g. all North Face legend templates).
    return _refine_symbol_crop(gray[cy0:cy1, cx0:cx1], tag=name, debug=debug)


def _select_cluster(
    kept: list[tuple[int, int, int, int, int]],
    gap: float,
    core: tuple[float, float],
) -> list[tuple[int, int, int, int, int]]:
    """Group surviving components into proximity clusters and return the cluster
    nearest the description text. Clusters that vertically overlap the row core
    band are preferred (so a taller region does not select a neighbouring row's
    glyph); nearest-text is the greatest right edge, ties broken by ink area."""
    comps = list(kept)
    parent = list(range(len(comps)))

    def find(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    def near(a, b):
        ax0, ay0, ax1, ay1 = a[0], a[1], a[0] + a[2], a[1] + a[3]
        bx0, by0, bx1, by1 = b[0], b[1], b[0] + b[2], b[1] + b[3]
        dx = max(0, max(ax0, bx0) - min(ax1, bx1))
        dy = max(0, max(ay0, by0) - min(ay1, by1))
        return dx <= gap and dy <= gap

    for i in range(len(comps)):
        for j in range(i + 1, len(comps)):
            if near(comps[i], comps[j]):
                parent[find(i)] = find(j)

    groups: dict[int, list] = {}
    for i, c in enumerate(comps):
        groups.setdefault(find(i), []).append(c)

    cy0, cy1 = core

    def overlaps_core(g) -> bool:
        gy0 = min(y for x, y, w, h, a in g)
        gy1 = max(y + h for x, y, w, h, a in g)
        return min(gy1, cy1) - max(gy0, cy0) > 0

    candidates = [g for g in groups.values() if overlaps_core(g)] or list(groups.values())
    # nearest the text = greatest right edge; break ties by total ink area.
    return max(
        candidates,
        key=lambda g: (max(x + w for x, y, w, h, a in g), sum(a for *_, a in g)),
    )


def _record_bbox(out: dict | None, x1, y1, x2, y2, sym_left, sym_right, desc_x,
                 source: str, band: tuple | None = None) -> None:
    """Record the crop's page-pixel box so the symbol-column invariant is provable
    by the caller and reportable in the run's legend diagnostics."""
    if out is None:
        return
    out.update({
        "x1": int(x1), "y1": int(y1), "x2": int(x2), "y2": int(y2),
        "sym_left": float(sym_left), "desc_x": float(desc_x),
        "sym_right": None if sym_right is None else float(sym_right),
        "source": source,
    })
    if band is not None:
        out["search_band"] = [int(band[0]), int(band[1])]


def _tag_fallback(
    gray: np.ndarray, rw: list, rh: float, W: int, H: int,
    x_limit: float | None = None, bbox_out: dict | None = None,
) -> np.ndarray | None:
    """Fallback: a short leading token (S / GFCI / SP …) used as a letter symbol.

    ``x_limit`` is the right edge of the row's symbol column. A leading token that
    starts beyond it is description text, not a letter symbol, and returning it
    would breach the symbol-column invariant that the caller enforces on the
    graphical path — so it is refused."""
    fw = rw[0]
    gap_ok = len(rw) == 1 or (rw[1][0] - fw[2]) > 0.3 * rh
    if x_limit is not None and fw[2] > x_limit:
        logger.debug("  tag fallback refused: leading token %r ends at x=%.0f, "
                     "past symbol column %.0f", fw[4][:12], fw[2], x_limit)
        return None
    if len(fw[4].strip()) <= 4 and gap_ok:
        bx0, by0 = int(max(0, fw[0] - _PAD)), int(max(0, fw[1] - _PAD))
        bx1, by1 = int(min(W, fw[2] + _PAD)), int(min(H, fw[3] + _PAD))
        if x_limit is not None:
            bx1 = int(min(bx1, x_limit))
        if bx1 - bx0 >= _MIN_SIDE and by1 - by0 >= _MIN_SIDE:
            if bbox_out is not None:
                bbox_out.update({"x1": bx0, "y1": by0, "x2": bx1, "y2": by1,
                                 "source": "tag_fallback"})
            return gray[by0:by1, bx0:bx1]
    return None


def _trim_and_validate(g: np.ndarray | None) -> np.ndarray | None:
    """Trim excess whitespace (keeping a ``_SYM_PAD`` margin) and reject empty /
    flat / noisy crops (Step 5).

    The ink bounding box is *not* cropped flush: a padding margin is preserved
    on every side so tiny symbols keep the surrounding context that stabilises
    normalised cross-correlation, rather than being shrink-wrapped to the ink."""
    if g is None or g.size == 0:
        logger.debug("trim | reject: empty/none input")
        return None
    if g.shape[0] < _MIN_SIDE or g.shape[1] < _MIN_SIDE:
        logger.debug("trim | reject: pre-trim too small (%dx%d < side %d)",
                     g.shape[1], g.shape[0], _MIN_SIDE)
        return None
    if float(g.std()) < _MIN_STD:                       # blank / near-uniform
        logger.debug("trim | reject: blank/near-uniform (std %.1f < %.1f)",
                     float(g.std()), _MIN_STD)
        return None
    ink = (g < _INK_LEVEL).astype(np.uint8)
    if ink.mean() <= 0.0:                               # empty
        logger.debug("trim | reject: no ink (empty crop)")
        return None
    ys, xs = np.where(ink > 0)
    gh, gw = g.shape[:2]
    y0 = max(0, int(ys.min()) - _SYM_PAD)
    y1 = min(gh, int(ys.max()) + 1 + _SYM_PAD)
    x0 = max(0, int(xs.min()) - _SYM_PAD)
    x1 = min(gw, int(xs.max()) + 1 + _SYM_PAD)
    g2 = g[y0:y1, x0:x1]
    if g2.shape[0] < _MIN_SIDE or g2.shape[1] < _MIN_SIDE:
        logger.debug("trim | reject: post-trim too small (%dx%d < side %d)",
                     g2.shape[1], g2.shape[0], _MIN_SIDE)
        return None
    n, _l, _s, _c = cv2.connectedComponentsWithStats(
        (g2 < _INK_LEVEL).astype(np.uint8), connectivity=8
    )
    if n - 1 > _MAX_COMPONENTS:                          # extremely noisy
        logger.debug("trim | reject: too noisy (components %d > %d)",
                     n - 1, _MAX_COMPONENTS)
        return None
    logger.debug("trim | accept crop %dx%d", g2.shape[1], g2.shape[0])
    return g2


# --- Adaptive crop refinement (symbol-extraction stage) ------------------- #
# Cleans a symbol crop BEFORE validation/matching: drops long thin leader-line /
# rule strokes and isolated border speckle, then re-frames tightly around the
# retained electrical glyph (the dominant connected component set) with the same
# symbol padding used elsewhere. It changes NEITHER validation NOR matching.
#
# Safety contract: a crop with nothing to remove is returned UNCHANGED (the exact
# same array object), so already-clean crops — e.g. every North Face legend
# template — are byte-for-byte unaffected and North Face output stays identical.
_REF_LEADER_ASPECT = 4.0     # bbox elongation identifying a leader / rule stroke
_REF_LEADER_THICK = 4        # px; a leader stroke is at most this thin on its short side
_REF_BORDER_FRAC = 0.06      # an edge-touching component below this fraction of the
                             # dominant component's area is isolated speckle/border
_REF_SPAN_FRAC = 0.85        # a component whose bbox covers >= this fraction of BOTH
                             # crop dimensions spans the crop (leader web / rule / frame)
_REF_SPAN_FILL = 0.25        # …and is sparse (fill <= this) → contamination, not a glyph


def _refine_symbol_crop(crop: np.ndarray | None, tag: str = "",
                        debug=None) -> np.ndarray | None:
    """Return a leader-/border-cleaned, tightly re-framed copy of ``crop``.

    Diagnostics (Original → Refined → Component Count → Removed Leader Pixels →
    Final Bounding Box) are logged. No-op (identity) when nothing is removed."""
    if cv2 is None or crop is None or crop.size == 0:
        return crop
    h0, w0 = crop.shape[:2]
    ink = (crop < _INK_LEVEL).astype(np.uint8)
    if int(ink.sum()) == 0:
        return crop
    n, _lab, stats, _cent = cv2.connectedComponentsWithStats(ink, connectivity=8)
    if n <= 1:
        return crop
    comps = [
        (int(stats[i, 0]), int(stats[i, 1]), int(stats[i, 2]), int(stats[i, 3]),
         int(stats[i, 4])) for i in range(1, n)
    ]

    def _spanning(w: int, h: int) -> bool:
        # a component whose bbox covers almost the whole crop (a leader web /
        # rule / frame drawn across the crop), as opposed to a compact glyph.
        return w >= _REF_SPAN_FRAC * w0 and h >= _REF_SPAN_FRAC * h0

    # The symbol is a COMPACT (non-crop-spanning) component. If none exists, the
    # crop is a single glyph that fills it (e.g. every North Face template and
    # every currently-passing bank crop) → nothing to clean → identity return.
    non_span = [c for c in comps
                if not _spanning(c[2], c[3]) and c[4] >= _MIN_COMP_AREA]
    if not non_span:
        return crop
    dom_area = max(a for *_r, a in non_span)   # the real glyph's area

    keep: list[tuple[int, int, int, int, int]] = []
    removed_leader = removed_border = 0
    for (x, y, w, h, area) in comps:
        aspect = max(w, h) / float(max(1, min(w, h)))
        fill = area / float(max(1, w * h))
        touches = x == 0 or y == 0 or (x + w) >= w0 or (y + h) >= h0
        # (2a) crop-spanning sparse structure: a leader web / rule / frame drawn
        #      across the whole crop while a compact glyph exists elsewhere.
        if _spanning(w, h) and fill <= _REF_SPAN_FILL:
            removed_leader += area
            continue
        # (2b) long thin leader / rule stroke.
        if aspect >= _REF_LEADER_ASPECT and min(w, h) <= _REF_LEADER_THICK:
            removed_leader += area
            continue
        # (3) isolated border artifact: touches the crop edge and is tiny vs the
        #     dominant glyph (a stray rule tick / table-frame fragment).
        if touches and area < _REF_BORDER_FRAC * dom_area:
            removed_border += area
            continue
        keep.append((x, y, w, h, area))
    # Never destroy the glyph; and if nothing was removed, return the crop AS-IS
    # (identity) so clean crops are provably unchanged.
    if not keep or (removed_leader == 0 and removed_border == 0):
        return crop
    # (4) re-frame around the retained dominant component set, + symbol padding.
    kx0 = min(x for x, y, w, h, a in keep)
    ky0 = min(y for x, y, w, h, a in keep)
    kx1 = max(x + w for x, y, w, h, a in keep)
    ky1 = max(y + h for x, y, w, h, a in keep)
    bx0, by0 = max(0, kx0 - _SYM_PAD), max(0, ky0 - _SYM_PAD)
    bx1, by1 = min(w0, kx1 + _SYM_PAD), min(h0, ky1 + _SYM_PAD)
    refined = crop[by0:by1, bx0:bx1]
    if refined.size == 0 or refined.shape[0] < _MIN_SIDE or refined.shape[1] < _MIN_SIDE:
        return crop            # refinement would under-cut the crop → keep original
    logger.info(
        "crop refine %-18s | orig=%dx%d -> refined=%dx%d | components=%d "
        "leader_px=%d border_px=%d | final_bbox=[%d,%d,%d,%d]",
        tag, w0, h0, refined.shape[1], refined.shape[0], n - 1,
        removed_leader, removed_border, bx0, by0, bx1 - bx0, by1 - by0,
    )
    return refined


@lru_cache(maxsize=1)
def _load_template_bank() -> tuple[tuple[str, tuple], ...]:
    """Load the bundled canonical ``tmpl_<class>.png`` crops as grayscale arrays.

    Cached (the bank is static on disk). Returns an immutable, hashable snapshot
    ``((name, flat_bytes+shape), ...)`` so ``lru_cache`` can hold it; callers
    rehydrate to ``{name: ndarray}`` via :func:`_fallback_bank_templates`.
    ``tmpl_duplex_outlet.png`` → class ``"duplex outlet"`` (``GFCI`` stays as-is).
    """
    if cv2 is None:
        return ()
    bank_dir = get_settings().template_bank_dir
    out: list[tuple[str, tuple]] = []
    try:
        paths = sorted(bank_dir.glob("tmpl_*.png"))
    except Exception:
        return ()
    for p in paths:
        name = p.stem[len("tmpl_"):].replace("_", " ").strip()
        if not name:
            continue
        try:
            img = cv2.imread(str(p), cv2.IMREAD_GRAYSCALE)
        except Exception:
            img = None
        if img is None or img.size == 0:
            continue
        out.append((name, (img.shape, img.tobytes())))
    logger.info("template bank | loaded %d canonical crop(s) from %s",
                len(out), bank_dir)
    return tuple(out)


def _fallback_bank_templates(vocab: set[str]) -> dict[str, np.ndarray]:
    """Bank templates restricted to the drawing's effective vocabulary.

    Only classes already valid for this drawing are supplied, so the fallback
    can never introduce exotic classes (mirrors the Sprint-1 vocabulary policy).
    """
    templates: dict[str, np.ndarray] = {}
    for name, (shape, raw) in _load_template_bank():
        if name in vocab:
            crop = np.frombuffer(raw, dtype=np.uint8).reshape(shape).copy()
            # Adaptive crop refinement before this bank template reaches
            # validation/matching (identity for already-clean crops).
            templates[name] = _refine_symbol_crop(crop, tag="bank:" + name)
    return templates


def _build_templates(
    legend_page: Page, legend: LegendResult, debug=None, pdf_path: str | None = None,
    learned_out: dict | None = None, resolver_seed: dict | None = None,
    vocabulary=None, identities_out: dict | None = None,
    uncollapse: bool = False,
) -> dict[str, np.ndarray]:
    """Extract one symbol template per canonical device from the legend page.

    ``learned_out`` (optional, self-learning only): when supplied, it is filled
    with ``{name: symbol_metadata_dict}`` for every template actually built, so
    the matcher can tell candidate (unknown) templates from production ones. It
    is never written on the OFF path (resolver stays ``None``), so callers that
    omit it — and the whole fixed-vocabulary path — are unaffected.

    ``uncollapse``: key each template by its LEGEND ROW rather than by the legacy
    canonical class, so "3 WAY SWITCH", "4 WAY SWITCH" and "DIMMER" each keep their
    own template and identity instead of three crops being merged into one
    ``switch`` template with two of them discarded. The legacy class is retained as
    metadata (``legacy_class``) and is what the adaptive per-family threshold is
    still looked up by, so matching behaviour per family is unchanged.

    ``vocabulary`` / ``identities_out`` (optional): the run's ``RunVocabulary`` and
    an out-dict filled with ``{template_key: identity}`` — the LEGEND ROW each
    template was cut from. This is what lets a detection carry its legend identity
    from creation instead of it being reconstructed later from the class name,
    which is impossible when several rows share one canonical class. Read-only with
    respect to template selection: supplying them changes no crop and no key."""
    templates: dict[str, np.ndarray] = {}
    legend_text_source = "embedded"
    _leg_ratio = 1.0   # crop downscale factor; 1.0 = embedded path (unchanged)
    if cv2 is None:
        return templates
    try:
        gray = _to_gray(legend_page.image)
    except Exception:
        return templates

    words = _words_px(legend_page, gray)
    if not words:
        # Raster legend: the PDF carries no embedded word boxes. Recover them by
        # OCR'ing THIS legend page only (lazy, cached). The result is the same
        # (x0,y0,x1,y1,text) pixel format, so everything below is unchanged and
        # unaware the boxes came from OCR.
        # Sprint-4 orientation recovery is GATED behind a flag (default OFF). It
        # reads rotated raster legends correctly, but recovered legends still
        # extract poor symbol crops (pending the Legend Symbol Extraction sprint),
        # which reduces detections — so the production OCR path stays FROZEN at
        # the baseline 0° behaviour until extraction is regression-free.
        if get_settings().legend_orientation_recovery:
            logger.info(
                "template build | legend page %d — orientation-aware OCR recovery "
                "ENABLED (flag)", legend_page.number,
            )
            gray, words, _leg_ratio = _recover_legend_ocr(legend_page, gray, pdf_path)
            legend_text_source = "raster_ocr"
        else:
            logger.info(
                "template build | legend page %d has no embedded word boxes "
                "(raster legend?) — baseline 0° OCR recovery (orientation "
                "recovery flag off)", legend_page.number,
            )
            words = _ocr_words_px(legend_page, gray)
            legend_text_source = "raster_ocr"
    if not words:
        logger.info(
            "template build: legend page has no word boxes (raster legend?) — "
            "cannot localise symbols; 0 templates"
        )
        return templates

    region = _legend_table_region(words)
    if region is None:
        logger.info(
            "template build: could not locate a symbol table on the legend page "
            "— 0 templates"
        )
        return templates
    sym_left, desc_x, y_top = region
    ink = _binary_ink(gray)
    blocks = _legend_table_blocks(words, ink)
    multi_block = len(blocks) > 1
    logger.info(
        "template build | symbol table at sym_left=%.0f desc_x=%.0f y_top=%.0f "
        "(%d column block(s))",
        sym_left, desc_x, y_top, max(1, len(blocks)),
    )

    # Restrict to the table band before clustering, so schematic annotations
    # elsewhere on the sheet cannot be mistaken for legend rows.
    band = [w for w in words if w[2] >= sym_left and (w[1] + w[3]) / 2.0 >= y_top - 5]
    heights = sorted(w[3] - w[1] for w in band if w[3] > w[1])
    med_h = heights[len(heights) // 2] if heights else 10.0
    # Drop over-tall boxes: rotated title-block / sidebar text on the far right
    # has word boxes spanning many table lines and would bridge adjacent rows
    # into one over-tall crop. Legend description text is a single ~1× line.
    band = [w for w in band if (w[3] - w[1]) <= 2.5 * med_h]
    if multi_block:
        # Side-by-side column groups must be clustered SEPARATELY. ``_cluster_rows``
        # groups by vertical proximity alone, so a LIGHTING row and the POWER row
        # beside it at the same y merge into one row whose text and word boxes span
        # both groups — the row then has no single symbol column at all. Partition
        # by block first, then cluster inside each, so every row belongs to exactly
        # one group and is extracted with that group's bounds.
        row_blocks: list[tuple[dict, dict | None]] = []
        for b in blocks:
            sub = [w for w in band
                   if b["sym_left"] <= w[0] < b["block_right"]
                   and b["y_top"] - 5 <= (w[1] + w[3]) / 2.0 <= b["y_bottom"]]
            row_blocks.extend((r, b) for r in _cluster_rows(sub, med_h))
        rows = [r for r, _ in row_blocks]
    else:
        rows = _cluster_rows(band, med_h)
        row_blocks = [(r, blocks[0] if blocks else None) for r in rows]

    # Several legend rows can map to one canonical class (many receptacle
    # variants → "duplex outlet"). Collect every valid crop per class, then pick
    # the cleanest representative: fewest connected components (a plain single
    # glyph beats a compound quad/labelled variant), ties broken by the larger
    # crop. Choosing by raw area alone would prefer an atypical compound symbol
    # that matches poorly against the plain glyph drawn on the sheets.
    candidates: dict[str, list[tuple[np.ndarray, int, int]]] = {}
    # The legend ROW each candidate crop came from, parallel to ``candidates`` so
    # the winning crop's identity is known after selection. Also records EVERY row
    # that collapsed onto a key, which is the honest record of an ambiguous class.
    row_ids: dict[str, list[dict]] = {}
    # template key -> the legacy canonical class, kept so the adaptive per-family
    # match threshold is still looked up by family even when the key is a legend row.
    legacy_of: dict[str, str] = {}
    device_rows = rejected = 0
    # Self-learning (Phase 1): when enabled, legend rows OUTSIDE the known
    # vocabulary are no longer skipped — they are resolved to CANDIDATE symbols
    # and become searchable templates. When disabled the ``_is_recognised_device``
    # gate below is unchanged, so the OFF path is byte-identical.
    self_learning = get_settings().self_learning
    resolver = AliasResolver(seed=resolver_seed) if self_learning else None
    learned_names: dict[str, object] = {}
    for idx, (row, row_block) in enumerate(row_blocks):
        text = row["text"]
        recognised = _is_recognised_device(text)
        if not recognised and not self_learning:
            continue
        device_rows += 1
        if self_learning:
            # Alias Resolver runs BEFORE canonicalisation. Known rows resolve to
            # the exact same canonical as the fixed path; unknown rows mint a new
            # candidate. Rejection of empty/border/text-only/noise crops is still
            # done downstream by the frozen validation — never here by vocabulary.
            sym = resolver.resolve(text, created_from=str(legend_page.number))
            name = sym.canonical if sym is not None else ""
            if sym is not None:
                learned_names[name] = sym
        else:
            name = _normalize_description(text)
        if not name:
            rejected += 1
            continue
        # Resolve the legend ROW first, so the template can be keyed by it.
        lsym = (vocabulary.register_row(text, page=legend_page.number, row_index=idx,
                                        text_source=legend_text_source)
                if vocabulary is not None else None)
        # For an OCR-RECOVERED legend, a row that the vocabulary gate refused must
        # not become a template either. The characters themselves are unreliable
        # here, and admitting the row anyway is how garbled text became counted
        # classes: measured on a raster legend, "12 fan by wired by furne c" reached
        # 8 detections and "height per schedule of" reached 1. An embedded-text
        # legend is unaffected — its rows are read, not guessed.
        if legend_text_source == "raster_ocr" and vocabulary is not None and lsym is None:
            rejected += 1
            logger.debug("template row %02d REFUSED (OCR row not accepted as a "
                         "legend symbol) text=%r", idx, text[:60])
            continue
        legacy_class = name
        if uncollapse and lsym is not None:
            # THE un-collapse. The key is the legend row's own wording, so rows that
            # share a legacy class no longer overwrite one another.
            name = lsym.display_name
        # AUDIT-ONLY: bind page + legend-row text + canonical name for this build.
        logger.info(
            "template build row %02d | page=%d key=%-28s legacy=%-16s legend_row=%r",
            idx, legend_page.number, name[:28], legacy_class, text[:60],
        )
        # Per-row bounds: a multi-block legend uses THIS row's own block, so the
        # symbol region of one block can never reach into the next.
        if multi_block and row_block is not None:
            r_left, r_desc, r_right = (row_block["sym_left"], row_block["desc_x"],
                                       row_block["sym_right"])
        else:
            r_left, r_desc, r_right = sym_left, desc_x, None
        crop_bbox: dict = {}
        try:
            crop = _trim_and_validate(
                _extract_symbol(gray, ink, row, r_left, r_desc, words, name, debug,
                                sym_right=r_right, bbox_out=crop_bbox)
            )
        except Exception:
            logger.debug("template row %02d EXC name=%r", idx, name, exc_info=True)
            crop = None
        if crop is None:
            rejected += 1
            logger.debug(
                "template row %02d REJECT name=%r text=%r", idx, name, text[:40]
            )
            continue
        ncomp = int(cv2.connectedComponentsWithStats(
            (crop < _INK_LEVEL).astype(np.uint8), connectivity=8)[0]) - 1
        area = crop.shape[0] * crop.shape[1]
        candidates.setdefault(name, []).append((crop, max(1, ncomp), area))
        # Bind this crop to the legend row that produced it, by the row's own text.
        # STRICT row-provenance lookup — never the class-name matcher, which would
        # attribute a switch-family row to whichever switch row happens to be
        # unambiguous by canonical class.
        row_ids.setdefault(name, []).append({
            "legend_symbol_id": getattr(lsym, "id", "") or "",
            "legend_display_name": getattr(lsym, "display_name", "") or text.strip(),
            "legend_canonical_name": getattr(lsym, "canonical_name", "") or name,
            "legend_row_index": idx,
            "legend_page": legend_page.number,
            "legend_row_text": text.strip()[:120],
        })
        logger.debug(
            "template row %02d CANDIDATE name=%r size=%dx%d comps=%d aspect=%.2f",
            idx, name, crop.shape[1], crop.shape[0], ncomp,
            crop.shape[1] / float(max(1, crop.shape[0])),
        )
        if len(candidates) >= _MAX_TEMPLATES:
            break

    # A row recovered by OCR contributes its IDENTITY to the run vocabulary above,
    # but its pixels are only matched when explicitly allowed — see
    # ``raster_legend_template_supply``. Measured: the crops cut from an OCR-recovered
    # legend were pictures of description text, not symbols.
    if (legend_text_source == "raster_ocr"
            and not get_settings().raster_legend_template_supply):
        logger.warning(
            "template build | legend page %d was recovered by OCR — its %d candidate "
            "crop(s) are NOT supplied as templates (symbol-column localisation on "
            "OCR words is not reliable; the recovered ROWS are still used as this "
            "run's vocabulary)", legend_page.number, len(candidates))
        candidates = {}

    for name, cands in candidates.items():
        best_i = min(range(len(cands)), key=lambda i: (cands[i][1], -cands[i][2]))
        crop, ncomp, area = cands[best_i]
        # Downscale the hi-DPI legend crop back to render-DPI scale so template
        # matching (which runs at render DPI) is unaffected. No-op (identity) for
        # the embedded path where _leg_ratio == 1.0 — keeps North Face identical.
        if _leg_ratio != 1.0:
            ds = cv2.resize(crop, None, fx=_leg_ratio, fy=_leg_ratio,
                            interpolation=cv2.INTER_AREA)
            if ds is not None and ds.shape[0] >= 1 and ds.shape[1] >= 1:
                crop = ds
        templates[name] = crop
        if identities_out is not None:
            rows = row_ids.get(name, [])
            chosen = rows[best_i] if best_i < len(rows) else {}
            others = [r for i, r in enumerate(rows) if i != best_i]
            identities_out[name] = {
                "template_key": name,
                "template_source": "legend",
                **{k: chosen.get(k, "") for k in (
                    "legend_symbol_id", "legend_display_name",
                    "legend_canonical_name", "legend_row_text")},
                "legend_row_index": chosen.get("legend_row_index", -1),
                "legend_page": chosen.get("legend_page"),
                "legacy_class": legacy_of.get(name, name),
                # Every OTHER legend row that collapsed onto this template key. When
                # this is non-empty the key names several distinct legend symbols and
                # the single id below is only the row the winning CROP came from.
                "collapsed_rows": [
                    {"legend_symbol_id": r.get("legend_symbol_id", ""),
                     "legend_display_name": r.get("legend_display_name", "")}
                    for r in others],
                "ambiguous": bool(others),
                # When several rows collapsed onto this key, the legend WORDING of
                # the winning row is not a truthful label for the class as a whole —
                # it would report every switch on the drawing as "DIMMER". The
                # legacy class name is the honest label until the rows are genuinely
                # separated; the winning row's id is still recorded for provenance.
                "display_name_is_representative": bool(others),
            }
        logger.info(
            "template SELECT name=%-16s size=%dx%d comps=%d (from %d candidate(s))"
            "%s",
            name, crop.shape[1], crop.shape[0], ncomp, len(cands),
            ("  legend_row=%r%s" % (
                (row_ids.get(name, [{}])[best_i] if best_i < len(row_ids.get(name, []))
                 else {}).get("legend_display_name", ""),
                (" (+%d other legend row(s) collapsed onto this key)"
                 % (len(cands) - 1)) if len(cands) > 1 else "")
             if row_ids.get(name) else ""),
        )
        if debug is not None:
            safe = name.replace(" ", "_").replace("/", "_")
            debug.image(f"extract_{safe}_final_template.png", crop)
            debug.image(f"tmpl_{safe}.png", crop)

    # Self-learning: surface the symbols actually learned this build (only those
    # that produced a validated template), with lifecycle metadata. Written to
    # debug + logged so ON-mode expansion is auditable. No effect on the OFF path.
    if resolver is not None:
        built = [
            learned_names[name].to_dict()  # type: ignore[attr-defined]
            for name in templates
            if name in learned_names
        ]
        new_candidates = [s for s in built if s["status"] == "candidate"]
        logger.info(
            "self-learning | templates_built=%d known=%d NEW_candidates=%d | %s",
            len(built), len(built) - len(new_candidates), len(new_candidates),
            [s["canonical"] for s in new_candidates],
        )
        if learned_out is not None:
            for name in templates:
                if name in learned_names:
                    learned_out[name] = learned_names[name].to_dict()  # type: ignore[attr-defined]
        if debug is not None:
            debug.json("candidate_symbols.json", built)

    logger.info(
        "template build | rows_detected=%d device_rows=%d templates_created=%d "
        "rejected=%d | sizes=%s",
        len(rows), device_rows, len(templates), rejected,
        {k: f"{v.shape[1]}x{v.shape[0]}" for k, v in templates.items()},
    )
    return templates


def _ocr_text(tmpl: np.ndarray) -> tuple[str, float]:
    """Best OCR token and its confidence for a template crop, or ``("", -1.0)``.

    Optional — returns a neutral result if pytesseract/tesseract is unavailable
    or errors. Only used as a *soft* diagnostic signal: at 12–16 px, OCR is
    unreliable (it both misses real text and hallucinates tokens on symbols), so
    it never gates on its own — it only contributes to ``text_likelihood`` when a
    multi-character alphanumeric token clears ``_V_OCR_CONF``.
    """
    try:  # pragma: no cover - depends on optional binary
        import pytesseract
    except Exception:
        return "", -1.0
    try:
        _thr, b = cv2.threshold(tmpl, 0, 255, cv2.THRESH_BINARY | cv2.THRESH_OTSU)
        up = cv2.resize(b, None, fx=12, fy=12, interpolation=cv2.INTER_NEAREST)
        up = cv2.copyMakeBorder(up, 30, 30, 30, 30, cv2.BORDER_CONSTANT, value=255)
        data = pytesseract.image_to_data(
            up, config="--psm 10", output_type=pytesseract.Output.DICT
        )
        best_txt, best_conf = "", -1.0
        for t, c in zip(data.get("text", []), data.get("conf", [])):
            t = str(t).strip()
            try:
                c = float(c)
            except (TypeError, ValueError):
                c = -1.0
            if t and c > best_conf:
                best_txt, best_conf = t, c
        return best_txt, best_conf
    except SystemExit:
        # pytesseract raises SystemExit (a BaseException, not an Exception)
        # when it can't parse the installed tesseract's version string (e.g.
        # a pre-4.0 build) — see ocr_engine._tesseract_available() for the
        # same failure mode. A plain `except Exception` does not catch it.
        return "", -1.0
    except Exception:
        return "", -1.0


def _template_metrics(tmpl: np.ndarray, with_ocr: bool = True) -> dict:
    """Compute the full measurable-property profile of a template crop.

    Every field the validation stage reasons about is derived here so the gate
    logic and the debug log share one source of truth."""
    h, w = tmpl.shape[:2]
    mask = (tmpl < _INK_LEVEL).astype(np.uint8)
    ink_px = int(mask.sum())
    area = int(w * h)
    ink_pct = ink_px / float(max(1, area))
    aspect = max(w, h) / float(max(1, min(w, h)))

    ncc = int(cv2.connectedComponentsWithStats(mask, connectivity=8)[0]) - 1

    # External contours → contour count, and largest-contour solidity/extent.
    cnts, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    cnts = [c for c in cnts if cv2.contourArea(c) >= 3.0]
    contour_count = len(cnts)
    solidity = extent = circularity = 0.0
    if cnts:
        c = max(cnts, key=cv2.contourArea)
        ca = cv2.contourArea(c)
        hull_a = cv2.contourArea(cv2.convexHull(c))
        solidity = ca / hull_a if hull_a > 0 else 0.0
        _bx, _by, bw, bh = cv2.boundingRect(c)
        extent = ca / float(bw * bh) if bw * bh > 0 else 0.0
        per = cv2.arcLength(c, True)
        circularity = (4.0 * np.pi * ca) / (per * per) if per > 0 else 0.0

    # Internal holes (RETR_CCOMP children) = evidence of real internal structure
    # (a ring, a boxed glyph, an X); a featureless disk has none.
    cc, hier = cv2.findContours(mask, cv2.RETR_CCOMP, cv2.CHAIN_APPROX_SIMPLE)
    holes = 0
    if hier is not None:
        for cnt, hh in zip(cc, hier[0]):
            if hh[3] != -1 and cv2.contourArea(cnt) >= 2.0:
                holes += 1

    # Ink sitting on the crop's outer 1-px frame → a table border / rule.
    frame = np.zeros_like(mask)
    frame[0, :] = frame[-1, :] = frame[:, 0] = frame[:, -1] = 1
    border_pct = float((mask & frame).sum()) / float(max(1, ink_px))

    ocr_text, ocr_conf = ("", -1.0)
    if with_ocr:
        ocr_text, ocr_conf = _ocr_text(tmpl)

    # --- likelihood scores (diagnostic; combine the weak signals above) ----- #
    is_alnum_word = ocr_text.isalnum() and len(ocr_text) >= 2
    text_likelihood = 0.0
    if is_alnum_word and ocr_conf >= _V_OCR_CONF:
        text_likelihood += 0.5
    if aspect > 1.6:
        text_likelihood += 0.25
    if border_pct > 0.12:
        text_likelihood += 0.25
    if ncc >= 3:
        text_likelihood += 0.20
    text_likelihood = min(1.0, text_likelihood)

    symbol_likelihood = 0.0
    if holes >= 1:                       # internal detail (ring / box / X)
        symbol_likelihood += 0.40
    if 0.12 <= ink_pct <= 0.45:          # a drawn glyph, not blank nor solid
        symbol_likelihood += 0.30
    if 0.30 <= extent <= 0.78:           # structured, not a filled blob
        symbol_likelihood += 0.20
    if circularity < _V_CIRC_BLOB:       # not a featureless disk
        symbol_likelihood += 0.10
    symbol_likelihood = max(0.0, min(1.0, symbol_likelihood - 0.5 * text_likelihood))

    return {
        "width": w,
        "height": h,
        "aspect_ratio": round(aspect, 2),
        "ink_pct": round(ink_pct, 3),
        "connected_components": ncc,
        "contour_count": contour_count,
        "solidity": round(solidity, 2),
        "extent": round(extent, 2),
        "circularity": round(circularity, 2),
        "holes": holes,
        "border_pct": round(border_pct, 3),
        "ocr_text": ocr_text,
        "ocr_conf": round(ocr_conf, 1),
        "text_likelihood": round(text_likelihood, 2),
        "symbol_likelihood": round(symbol_likelihood, 2),
    }


def _validate_template(name: str, tmpl: np.ndarray) -> tuple[bool, str, dict]:
    """Return ``(passed, reason, metrics)`` for one extracted template.

    Gates are checked most-decisive first; the first failing gate names the
    reason. A template that clears every gate is PASSed as an electrical-symbol
    candidate. Precision-first: each gate fires only on measurably-unambiguous
    junk, so a genuine symbol is never rejected."""
    m = _template_metrics(tmpl)
    w, h = m["width"], m["height"]

    # AUDIT-ONLY: observe the full metric profile of every template inspected.
    logger.debug(
        "template inspect | name=%-16s size=%dx%d aspect=%.2f ink=%.1f%% cc=%d "
        "contours=%d solidity=%.2f extent=%.2f circ=%.2f holes=%d border=%.1f%% "
        "ocr=%r ocr_conf=%.0f text_lk=%.2f sym_lk=%.2f",
        name, w, h, m["aspect_ratio"], m["ink_pct"] * 100.0,
        m["connected_components"], m["contour_count"], m["solidity"], m["extent"],
        m["circularity"], m["holes"], m["border_pct"] * 100.0,
        m["ocr_text"], m["ocr_conf"], m["text_likelihood"], m["symbol_likelihood"],
    )

    if w < _V_MIN_SIDE or h < _V_MIN_SIDE or w * h < _V_MIN_AREA:
        return False, (
            f"tiny-glyph ({w}x{h}, area={w * h} < {_V_MIN_AREA}) — too small for "
            "stable NCC"
        ), m
    if m["ink_pct"] < _V_MIN_INK:
        return False, (
            f"blank/near-empty (ink={m['ink_pct']:.1%} < {_V_MIN_INK:.0%})"
        ), m
    if m["ink_pct"] > _V_MAX_INK:
        return False, (
            f"over-dense fill (ink={m['ink_pct']:.1%} > {_V_MAX_INK:.0%}) — solid "
            "blob / letterform / noise"
        ), m
    if m["aspect_ratio"] > _V_MAX_ASPECT:
        return False, (
            f"wide-aspect strip (aspect={m['aspect_ratio']} > {_V_MAX_ASPECT}) — "
            "text row / rule / leader line"
        ), m
    if m["extent"] < _V_MIN_EXTENT:
        return False, (
            f"leader-line/rule (extent={m['extent']} < {_V_MIN_EXTENT})"
        ), m
    if m["border_pct"] > _V_MAX_BORDER:
        return False, (
            f"table-border/framed ({m['border_pct']:.1%} of ink on crop frame > "
            f"{_V_MAX_BORDER:.0%})"
        ), m
    if (
        m["ocr_text"].isalnum()
        and len(m["ocr_text"]) >= 2
        and m["ocr_conf"] >= _V_OCR_CONF
    ):
        return False, (
            f"text glyph (OCR='{m['ocr_text']}' conf={m['ocr_conf']} >= "
            f"{_V_OCR_CONF})"
        ), m
    if (
        m["circularity"] >= _V_CIRC_BLOB
        and m["solidity"] >= _V_SOLID_BLOB
        and m["holes"] <= 1
    ):
        return False, (
            f"low-discriminative solid blob (circularity={m['circularity']}, "
            f"solidity={m['solidity']}, holes={m['holes']})"
        ), m
    if m["symbol_likelihood"] < _V_MIN_SYMBOL:
        return False, (
            f"low symbol-likelihood ({m['symbol_likelihood']} < {_V_MIN_SYMBOL})"
        ), m
    return True, "electrical-symbol candidate", m


# --- AUDIT-ONLY diagnostics (Sprint: template instrumentation) ------------- #
# Pure observation. Maps a validation ``reason`` string + metrics to a
# (rule_name, current_value, threshold) triple for structured logging and for
# bucketing the top rejection reasons. Reads only; it makes NO decision and is
# never consulted by matching, fusion or the JSON output.
def _reason_fields(reason: str, m: dict) -> tuple[str, str, str]:
    r = (reason or "").lower()
    if "tiny-glyph" in r:
        return ("Tiny Glyph", f"{m['width']}x{m['height']} area={m['width'] * m['height']}",
                f"area>={_V_MIN_AREA}, side>={_V_MIN_SIDE}")
    if "blank" in r or "near-empty" in r:
        return ("Ink% (low)", f"{m['ink_pct']:.3f}", f">= {_V_MIN_INK}")
    if "over-dense" in r:
        return ("Ink% (high)", f"{m['ink_pct']:.3f}", f"<= {_V_MAX_INK}")
    if "wide-aspect" in r:
        return ("Aspect Ratio", f"{m['aspect_ratio']}", f"<= {_V_MAX_ASPECT}")
    if "leader-line" in r:
        return ("Leader Line (extent)", f"{m['extent']}", f">= {_V_MIN_EXTENT}")
    if "table-border" in r or "framed" in r:
        return ("Border Contact", f"{m['border_pct']:.3f}", f"<= {_V_MAX_BORDER}")
    if "text glyph" in r or "ocr=" in r:
        return ("OCR Text", f"'{m['ocr_text']}'@conf{m['ocr_conf']}", f"conf < {_V_OCR_CONF}")
    if "solid blob" in r:
        return ("Solid Blob", f"circ={m['circularity']} solid={m['solidity']} holes={m['holes']}",
                f"circ<{_V_CIRC_BLOB} & solid<{_V_SOLID_BLOB}")
    if "symbol-likelihood" in r:
        return ("Symbol Likelihood", f"{m['symbol_likelihood']}", f">= {_V_MIN_SYMBOL}")
    return ("(passed/other)", "-", "-")


def _validate_templates(
    templates: dict[str, np.ndarray], debug=None
) -> dict[str, np.ndarray]:
    """Stage 4a — image-only quality gate between extraction and matchTemplate.

    Only PASS templates are forwarded to the matcher. Every template is logged
    with the required flow (extracted → validation → PASS/REJECT → reason →
    forwarded?) and, when a debug writer is present, the full metric profile is
    written to ``template_validation.json`` (a new, additive artifact — no
    existing output is changed)."""
    passed: dict[str, np.ndarray] = {}
    report: list[dict] = []
    for name, tmpl in templates.items():
        ok, reason, m = _validate_template(name, tmpl)
        logger.info(
            "template validate | extracted=%-16s size=%dx%d aspect=%.2f ink=%.1f%% "
            "cc=%d contours=%d solidity=%.2f extent=%.2f circ=%.2f holes=%d "
            "border=%.1f%% ocr=%r ocr_conf=%.0f text_lk=%.2f sym_lk=%.2f -> %s | %s "
            "| forwarded=%s",
            name, m["width"], m["height"], m["aspect_ratio"], m["ink_pct"] * 100.0,
            m["connected_components"], m["contour_count"], m["solidity"],
            m["extent"], m["circularity"], m["holes"], m["border_pct"] * 100.0,
            m["ocr_text"], m["ocr_conf"], m["text_likelihood"], m["symbol_likelihood"],
            "PASS" if ok else "REJECT", reason, ok,
        )
        if not ok:
            _rule, _cur, _thr = _reason_fields(reason, m)
            logger.info(
                "  REJECTED %-16s | Rule: %-20s Current: %-24s Threshold: %s",
                name, _rule, _cur, _thr,
            )
        report.append({"name": name, "passed": ok, "reason": reason, **m})
        if ok:
            passed[name] = tmpl

    logger.info(
        "template validation | extracted=%d passed=%d rejected=%d | passed=%s",
        len(templates), len(passed), len(templates) - len(passed),
        list(passed.keys()),
    )
    # AUDIT-ONLY: Template Validation Report + top rejection reasons (observation).
    _buckets: dict[str, int] = {}
    for _r in report:
        if not _r["passed"]:
            _bkt, _, _ = _reason_fields(_r["reason"], _r)
            _buckets[_bkt] = _buckets.get(_bkt, 0) + 1
    logger.info("===== TEMPLATE VALIDATION REPORT =====")
    logger.info("  Templates Built (validation input): %d", len(templates))
    logger.info("  Templates Passed                  : %d", len(passed))
    logger.info("  Templates Rejected                : %d",
                len(templates) - len(passed))
    logger.info("  Top Rejection Reasons:")
    for _bkt, _cnt in sorted(_buckets.items(), key=lambda kv: -kv[1]):
        logger.info("     %-22s %d", _bkt, _cnt)
    logger.info("======================================")
    if debug is not None:
        debug.json("template_validation.json", report)
    return passed


def _peaks(res: np.ndarray, threshold: float, tw: int, th: int, limit: int = 64):
    """Greedy local-maxima suppression on a correlation map — one hit per glyph."""
    work = res.copy()
    out: list[tuple[int, int, float]] = []
    for _ in range(limit):
        idx = int(np.argmax(work))
        y, x = np.unravel_index(idx, work.shape)
        score = float(work[y, x])
        if score < threshold:
            break
        out.append((int(x), int(y), score))
        y0, y1 = max(0, y - th // 2), min(work.shape[0], y + th // 2 + 1)
        x0, x1 = max(0, x - tw // 2), min(work.shape[1], x + tw // 2 + 1)
        work[y0:y1, x0:x1] = -1.0
    return out


def _resize(tmpl: np.ndarray, sc: float) -> np.ndarray | None:
    try:
        interp = cv2.INTER_AREA if sc < 1.0 else cv2.INTER_LINEAR
        return cv2.resize(tmpl, None, fx=sc, fy=sc, interpolation=interp)
    except Exception:
        return None


def _iou(a: tuple, b: tuple) -> float:
    ax0, ay0, ax1, ay1 = a[0], a[1], a[0] + a[2], a[1] + a[3]
    bx0, by0, bx1, by1 = b[0], b[1], b[0] + b[2], b[1] + b[3]
    ix0, iy0 = max(ax0, bx0), max(ay0, by0)
    ix1, iy1 = min(ax1, bx1), min(ay1, by1)
    iw, ih = max(0, ix1 - ix0), max(0, iy1 - iy0)
    inter = iw * ih
    if inter == 0:
        return 0.0
    union = a[2] * a[3] + b[2] * b[3] - inter
    return inter / float(union) if union > 0 else 0.0


def _nms(dets: list, iou_thresh: float) -> list:
    """IoU non-maximum suppression across all templates/scales on a page."""
    kept: list = []
    for d in sorted(dets, key=lambda d: d[5], reverse=True):
        box = (d[1], d[2], d[3], d[4])
        if all(_iou(box, (k[1], k[2], k[3], k[4])) <= iou_thresh for k in kept):
            kept.append(d)
    return kept


# --- Dynamic matching: multi-feature verification (self-learning) --------- #
# NCC alone is fragile for the small / generic UNKNOWN templates self-learning
# produces (a low-structure glyph correlates with lots of unrelated ink). Each
# NCC peak from a CANDIDATE template is therefore re-checked with shape evidence
# — connected-component agreement, Hu-moment / shape distance (cv2.matchShapes),
# aspect ratio and ink density — and kept only when the region genuinely looks
# like the template. This runs ONLY for candidate templates (self-learning ON);
# production templates keep pure NCC, so the OFF path is byte-identical.
_SHAPE_HU_MAX = 1.0       # matchShapes(I1) distance above this = grossly different
_SHAPE_INK_LO = 0.3       # region/template ink-ratio must fall in [lo, hi] …
_SHAPE_INK_HI = 3.0       # … i.e. not near-blank and not a dense blob
_SHAPE_CC_SLACK = 2       # region CC count may exceed the template's by at most this ×


def _ink_mask(g: np.ndarray) -> np.ndarray:
    return (g < _INK_LEVEL).astype(np.uint8)


def _dominant_contour(mask: np.ndarray):
    cnts, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    cnts = [c for c in cnts if cv2.contourArea(c) >= 1.0]
    return max(cnts, key=cv2.contourArea) if cnts else None


def _shape_features(mask: np.ndarray) -> dict:
    """Shape descriptors used by the multi-feature match score."""
    h, w = mask.shape[:2]
    cc = int(cv2.connectedComponentsWithStats(mask, connectivity=8)[0]) - 1
    return {
        "cc": max(0, cc),
        "ink": float(mask.mean()),
        "aspect": max(w, h) / float(max(1, min(w, h))),
    }


def _match_score(region_gray: np.ndarray, tmpl_gray: np.ndarray) -> dict:
    """Combined match evidence between a matched region and its template.

    Returns the individual features (ncc-independent) plus a boolean ``ok``: the
    region must not be near-blank/over-dense, must not shatter into far more
    connected components than the template, and its dominant contour must be
    shape-similar (Hu moments via matchShapes). Conservative sanity bounds — they
    reject gross mismatches (random ink / blank / wrong shape), not fine detail.
    """
    if region_gray.size == 0 or tmpl_gray.size == 0:
        return {"ok": False, "hu": 9.9, "cc_r": 0, "cc_t": 0, "ink_ratio": 0.0}
    t = tmpl_gray
    if region_gray.shape != t.shape:
        t = cv2.resize(t, (region_gray.shape[1], region_gray.shape[0]))
    rm, tm = _ink_mask(region_gray), _ink_mask(t)
    rf, tf = _shape_features(rm), _shape_features(tm)
    ink_ratio = rf["ink"] / max(1e-6, tf["ink"])
    rc, tc = _dominant_contour(rm), _dominant_contour(tm)
    hu = (cv2.matchShapes(rc, tc, cv2.CONTOURS_MATCH_I1, 0.0)
          if rc is not None and tc is not None else 9.9)
    cc_ok = rf["cc"] <= max(1, tf["cc"]) * _SHAPE_CC_SLACK + 1
    ink_ok = _SHAPE_INK_LO <= ink_ratio <= _SHAPE_INK_HI
    hu_ok = hu <= _SHAPE_HU_MAX
    return {
        "ok": bool(cc_ok and ink_ok and hu_ok),
        "hu": round(float(hu), 3), "cc_r": rf["cc"], "cc_t": tf["cc"],
        "ink_ratio": round(float(ink_ratio), 3),
    }


def _verify_candidate_detections(
    document: Document, detections: list, templates: dict[str, np.ndarray],
    candidate_names: set[str], legend_page_index: int | None,
) -> list:
    """Drop candidate-template detections whose region fails the multi-feature
    shape check. Production-template detections pass through untouched."""
    if not candidate_names:
        return detections
    grays: dict[int, np.ndarray] = {}
    for p in document.unique_pages:
        if p.index == legend_page_index:
            continue
        try:
            grays[p.number] = _to_gray(p.image)
        except Exception:
            continue
    kept: list = []
    dropped = 0
    for d in detections:
        if d.name not in candidate_names:
            kept.append(d)
            continue
        g = grays.get(d.page)
        tmpl = templates.get(d.name)
        if g is None or tmpl is None:
            kept.append(d)
            continue
        x, y = int(d.bbox.x), int(d.bbox.y)
        w, h = int(d.bbox.w), int(d.bbox.h)
        region = g[max(0, y):y + h, max(0, x):x + w]
        if _match_score(region, tmpl)["ok"]:
            kept.append(d)
        else:
            dropped += 1
    if dropped:
        logger.info("dynamic matching | shape-verify dropped %d candidate "
                    "detection(s) failing NCC+shape agreement", dropped)
    return kept


# --- Plan-symbol learning (template SUPPLY) ------------------------------- #
# Derive a consultant-specific template from the symbols ACTUALLY DRAWN on the
# plan sheets, instead of from the legend / generic bank. The legend is still the
# sole source of the semantic *label*; only the pixels come from the plan. This
# module only produces candidate templates — validation and matching stay frozen.
_PL_MIN_INSTANCES = 3     # need at least this many detected instances to learn
_PL_NORM = (24, 24)       # common size for clustering-by-correlation


def _plan_learn_template(
    document: Document, class_dets: list, legend_page_index: int | None
) -> np.ndarray | None:
    """Learn one template for a class from its detected plan instances.

    Crops every detected instance, clusters them by normalised-correlation
    similarity, and returns the medoid crop of the dominant (most repeated,
    geometrically consistent) cluster — the representative plan symbol. Returns
    ``None`` when there is not enough evidence."""
    if cv2 is None or len(class_dets) < _PL_MIN_INSTANCES:
        return None
    grays: dict[int, np.ndarray] = {}
    for p in document.unique_pages:
        if p.index == legend_page_index:
            continue
        try:
            grays[p.number] = _to_gray(p.image)
        except Exception:
            continue
    crops: list[np.ndarray] = []
    for d in class_dets:
        g = grays.get(d.page)
        if g is None:
            continue
        x, y = int(d.bbox.x), int(d.bbox.y)
        w, h = int(d.bbox.w), int(d.bbox.h)
        # Crop the plan symbol tight to the detected box — a tight glyph crop
        # generalises across instances far better than one carrying variable
        # surrounding context (context lowers NCC on a busy sheet).
        c = g[max(0, y):y + h, max(0, x):x + w]
        if c.size and c.shape[0] >= _MIN_SIDE and c.shape[1] >= _MIN_SIDE:
            crops.append(c)
    if len(crops) < _PL_MIN_INSTANCES:
        return None
    # normalised feature vectors for correlation clustering
    feats: list[np.ndarray] = []
    for c in crops:
        n = cv2.resize(c, _PL_NORM).astype(np.float32).ravel()
        n = (n - n.mean()) / (n.std() + 1e-6)
        feats.append(n)
    m = len(feats)
    sim = np.zeros((m, m), dtype=np.float32)
    for i in range(m):
        for j in range(i, m):
            s = float(np.dot(feats[i], feats[j])) / feats[i].size
            sim[i, j] = sim[j, i] = s
    # dominant cluster = instances mutually similar to the best-connected member
    # (correlation >= 0.5); its medoid is the most representative plan symbol.
    connect = (sim >= 0.5).sum(axis=1)
    seed = int(np.argmax(connect))
    members = [i for i in range(m) if sim[seed, i] >= 0.5]
    if len(members) < _PL_MIN_INSTANCES:
        return None
    medoid = max(members, key=lambda i: float(sim[i, members].sum()))
    rep = crops[medoid]
    # A genuinely small plan glyph (e.g. 32d04's ~13px dots) is a valid symbol
    # but its tight crop can fall a hair under the usable-template minimum. Add a
    # uniform WHITE border — the clear space every plan symbol sits in — to reach
    # that minimum WITHOUT injecting variable context. This changes only the
    # supplied template's framing; it introduces no new size threshold and does
    # not alter the validation stage (the crop still passes/fails it on merit).
    h0, w0 = rep.shape[:2]
    need = max(0, (_V_MIN_SIDE + 2) - h0), max(0, (_V_MIN_SIDE + 2) - w0)
    py, px = (need[0] + 1) // 2, (need[1] + 1) // 2
    if py or px:
        rep = cv2.copyMakeBorder(rep, py, py, px, px, cv2.BORDER_CONSTANT, value=255)
    return rep


def _match_on_plan_pages(
    document: Document, templates: dict[str, np.ndarray],
    legend_page_index: int | None, threshold: float,
    identities: dict | None = None,
) -> list[SymbolDetection]:
    """Match ``templates`` over the plan sheets with the SAME frozen matcher
    (identical scales / peaks / NMS as the primary pass). Used only for
    plan-learned templates, so the primary matching path stays byte-identical.

    ``identities`` carries the legend provenance of each template key. It matters
    because this path REPLACES a class's detections wholesale, so without it a
    plan-learned template would silently strip the legend identity from every
    detection of that class. The plan template is derived from instances of the
    SAME class, so it inherits that class's legend row."""
    out: list[SymbolDetection] = []
    for page in document.unique_pages:
        if page.index == legend_page_index or not page.is_template_candidate:
            continue
        try:
            gray = _to_gray(page.image)
        except Exception:
            continue
        page_dets: list = []
        for name, tmpl in templates.items():
            name_thr = _threshold_for(name, threshold)
            for sc in _SCALES:
                t = tmpl if sc == 1.0 else _resize(tmpl, sc)
                if t is None:
                    continue
                th, tw = t.shape[:2]
                if th < 4 or tw < 4 or th >= gray.shape[0] or tw >= gray.shape[1]:
                    continue
                try:
                    res = cv2.matchTemplate(gray, t, cv2.TM_CCOEFF_NORMED)
                except cv2.error:
                    continue
                for (x, y, conf) in _peaks(res, name_thr, tw, th, limit=_PEAK_LIMIT):
                    page_dets.append((name, x, y, tw, th, conf))
        for (name, x, y, tw, th, conf) in _nms(page_dets, _NMS_IOU):
            out.append(SymbolDetection(
                name=name, page=page.number,
                bbox=BoundingBox(x=float(x), y=float(y), w=float(tw), h=float(th)),
                confidence=min(float(conf), 0.99), source="template",
                legend_symbol_id=((identities or {}).get(name) or {}).get(
                    "legend_symbol_id", ""),
            ))
    return out


# --- Supplementary (multi-source) template generation --------------------- #
# Legend discovery (legend_detector) now exposes ``LegendResult.sources``: a
# PRIMARY electrical symbol legend plus SUPPLEMENTARY graphical sources such as a
# Lighting Fixture Schedule. The primary is still built by ``_build_templates``
# exactly as before. Supplementary sources are handled here: they are frequently
# drawn ROTATED (a schedule laid sideways on a plan sheet, rotation=90) and their
# symbol lives in an explicit SYMBOL column next to description / mark / catalog /
# manufacturer text that must be ignored.
#
# This phase only GENERATES the supplementary template group. It is returned
# separately and is deliberately NOT merged into the primary templates and NOT
# matched — wiring into the matcher is a later phase.
_SUPP_SOURCE_CLASS: dict[str, str] = {
    "lighting_fixture_schedule": "light fixture",
    "luminaire_schedule": "light fixture",
    "lighting_legend": "light fixture",
    "fire_alarm_legend": "fire alarm device",
}
_SUPP_MAX_GLYPH = 3.5     # a legend glyph is ≤ this × median text height
_SUPP_ROW_GAP = 2.5       # schedule ends at a vertical gap > this × median height


def _rotate_gray_and_words(
    gray: np.ndarray, words: list, clockwise: bool
) -> tuple[np.ndarray, list]:
    """Rotate a raster **and its raster-aligned word boxes together** by 90°.

    Only this extracted supplementary source is rotated — never the PDF page and
    never other pages. Because the word boxes are already in ``gray``'s pixel
    frame, applying the same 90° image rotation to both keeps them aligned."""
    h, w = gray.shape[:2]
    if clockwise:
        g = cv2.rotate(gray, cv2.ROTATE_90_CLOCKWISE)

        def mp(x, y):
            return (h - 1 - y, x)
    else:
        g = cv2.rotate(gray, cv2.ROTATE_90_COUNTERCLOCKWISE)

        def mp(x, y):
            return (y, w - 1 - x)

    out = []
    for (x0, y0, x1, y1, t) in words:
        ax, ay = mp(x0, y0)
        bx, by = mp(x1, y1)
        out.append((min(ax, bx), min(ay, by), max(ax, bx), max(ay, by), t))
    return g, out


def _sym_desc_pairs(words: list) -> int:
    """Count SYMBOL headers that have a DESCRIPTION header to their right on the
    same header row — the signature of an upright ``… SYMBOL … DESCRIPTION …``
    table, used to choose the correct 90° rotation direction."""
    syms = [(b[0], (b[1] + b[3]) / 2.0) for b in words
            if str(b[4]).upper().strip(" :.") == "SYMBOL"]
    descs = [(b[0], (b[1] + b[3]) / 2.0) for b in words
             if str(b[4]).upper().strip(" :.") == "DESCRIPTION"]
    return sum(
        1 for sx, sy in syms
        if any(dx > sx and abs(dy - sy) < 8 for dx, dy in descs)
    )


def _orient_symbol_table(gray: np.ndarray, words: list) -> tuple[np.ndarray, list]:
    """Bring a 90°-rotated symbol table upright, choosing the rotation direction
    that puts DESCRIPTION to the right of SYMBOL (natural reading order)."""
    best = None
    for clockwise in (True, False):
        g, w = _rotate_gray_and_words(gray, words, clockwise)
        pairs = _sym_desc_pairs(w)
        if best is None or pairs > best[0]:
            best = (pairs, g, w)
    return best[1], best[2]


def _schedule_bottom(
    words: list, sym_hdr: tuple, desc_x: float, med_h: float, H: int
) -> int:
    """Bottom y of a schedule's row block, so graphics drawn on the plan *below*
    the schedule are never captured as symbols.

    Prefers the MARK column — one short type tag per fixture row (``A``, ``PD1``,
    ``EF-1`` …) that exists only inside the table, so its lowest tag marks the
    table bottom while longer words (note headings, plan labels) are excluded.
    Falls back to walking description rows and stopping at the first wide gap."""
    sx0, sy0, sx1, sy1 = sym_hdr
    marks = [b for b in words
             if str(b[4]).upper().strip(" :.") == "MARK"
             and b[0] < sx0 and (sy0 - 8) <= (b[1] + b[3]) / 2.0 <= (sy1 + 8)]
    if marks:
        m = min(marks, key=lambda b: b[0])
        mx0, mx1 = m[0] - 4, m[2] + 0.6 * (sx0 - m[2]) + 4
        tags = [b for b in words
                if mx0 <= b[0] < mx1 and (b[1] + b[3]) / 2.0 > sy1 + 2
                and 1 <= len(str(b[4]).strip()) <= 5]
        if tags:
            return int(min(H, max(b[3] for b in tags) + 1.5 * med_h))
    ys = sorted(
        (b[1] + b[3]) / 2.0 for b in words
        if desc_x - 4 <= b[0] < desc_x + 60 * med_h
        and (b[1] + b[3]) / 2.0 > sy1 + 2
        and len(str(b[4]).strip()) >= 2
    )
    if not ys:
        return int(min(H, sy1 + 40 * med_h))
    bottom = ys[0]
    for yc in ys[1:]:
        if yc - bottom > _SUPP_ROW_GAP * med_h:
            break
        bottom = yc
    return int(min(H, bottom + 2 * med_h))


def _extract_symbol_column(gray: np.ndarray, words: list) -> list[np.ndarray]:
    """Extract validated graphical glyphs from every SYMBOL column on an upright
    legend/schedule raster.

    ONLY the SYMBOL column (between the SYMBOL header and the next DESCRIPTION
    header) is read, so description text, fixture marks, catalog numbers,
    manufacturer data and specification notes are never captured. Each candidate
    glyph passes the same ``_trim_and_validate`` + ``_validate_template`` gates as
    a primary template, so extraction quality is identical."""
    crops: list[np.ndarray] = []

    def hdr(name: str) -> list[tuple[float, float, float, float]]:
        return sorted(
            ((b[0], b[1], b[2], b[3]) for b in words
             if str(b[4]).upper().strip(" :.") == name),
            key=lambda z: z[0],
        )

    syms, descs = hdr("SYMBOL"), hdr("DESCRIPTION")
    if not syms:
        return crops
    ink = _binary_ink(gray)
    H, W = gray.shape[:2]
    heights = sorted(b[3] - b[1] for b in words if 0 < b[3] - b[1] < 40)
    med_h = heights[len(heights) // 2] if heights else 8.0

    for (sx0, sy0, sx1, sy1) in syms:
        right = [d for d in descs if d[0] > sx1
                 and abs(((d[1] + d[3]) / 2.0) - ((sy0 + sy1) / 2.0)) < 8]
        if not right:
            continue
        dx0 = min(right, key=lambda d: d[0])[0]
        colx0 = int(max(0, sx0 - 0.5 * (sx1 - sx0)))
        colx1 = int(dx0 - 2)
        if colx1 - colx0 < _MIN_SIDE:
            continue
        ytop = int(sy1 + 2)
        ybot = _schedule_bottom(words, (sx0, sy0, sx1, sy1), dx0, med_h, H)
        strip = ink[ytop:ybot, colx0:colx1]
        if strip.size == 0:
            continue
        n, _lab, stats, _c = cv2.connectedComponentsWithStats(strip, connectivity=8)
        for i in range(1, n):
            x, y, w, h, area = (
                int(stats[i, 0]), int(stats[i, 1]), int(stats[i, 2]),
                int(stats[i, 3]), int(stats[i, 4]),
            )
            if area < _MIN_COMP_AREA * 3 or w < _V_MIN_SIDE or h < _V_MIN_SIDE:
                continue
            if max(w, h) > _SUPP_MAX_GLYPH * med_h + 8:   # table rule / plan block
                continue
            gx0, gy0 = colx0 + x, ytop + y
            crop = _trim_and_validate(
                gray[max(0, gy0 - _SYM_PAD):gy0 + h + _SYM_PAD,
                     max(0, gx0 - _SYM_PAD):gx0 + w + _SYM_PAD]
            )
            if crop is None:
                continue
            ok, _reason, _m = _validate_template("light fixture", crop)
            if ok:
                crops.append(crop)
    return crops


def _build_supplementary_templates(
    document: Document, legend: LegendResult, debug=None
) -> dict[str, np.ndarray]:
    """Generate the supplementary template group (e.g. lighting) from every
    non-primary graphical source in ``legend.sources``.

    Rotation-aware (rotation=90 sources are de-rotated first) and SYMBOL-column
    only. Returned SEPARATELY: the caller does NOT merge it into the primary
    templates and does NOT match it — this phase only generates."""
    group: dict[str, np.ndarray] = {}
    if cv2 is None:
        return group
    for src in getattr(legend, "sources", None) or []:
        if src.is_primary or not src.has_graphical_symbols:
            continue
        base = _SUPP_SOURCE_CLASS.get(src.source_type)
        if base is None:                       # not a lighting/FA graphical source
            continue
        try:
            page = document.pages[src.page_index]
            gray = _to_gray(page.image)
            words = _words_px(page, gray)
            if src.rotation == 90:
                gray, words = _orient_symbol_table(gray, words)
            crops = _extract_symbol_column(gray, words)
        except Exception:
            logger.debug(
                "supplementary source page=%s failed", src.page_index, exc_info=True
            )
            continue
        for idx, crop in enumerate(crops, start=1):
            key = f"{base} [{src.source_type} p{page.number} #{idx}]"
            group[key] = crop
        logger.info(
            "supplementary source | page=%d type=%s rotation=%d -> %d %s glyph(s)",
            page.number, src.source_type, src.rotation, len(crops), base,
        )
    return group


# --- Parallel lighting matcher (independent, debug-only) ------------------ #
# A dedicated matcher for the supplementary lighting template group. It is a
# SEPARATE code path from the production electrical matcher above (which is left
# byte-for-byte untouched): it runs only over the lighting templates, after the
# electrical matcher completes, and its detections are logged for inspection but
# NEVER merged into the returned production detections.
#
# Lighting templates are cut from a 90°-corrected schedule, so plan instances can
# appear at any orthogonal orientation — the template is therefore matched at
# 0/90/180/270. Mirroring is intentionally omitted (the existing matching
# utilities do not support it). All quality gates — the global acceptance
# threshold via ``_threshold_for``, ``_peaks`` local-maxima suppression, ``_SCALES``
# and ``_NMS_IOU`` — are reused unchanged: no thresholds or tuning are introduced.
_LIGHT_ROTATIONS = (0, 90, 180, 270)


def _rotate_template(t: np.ndarray, deg: int) -> np.ndarray:
    if deg == 90:
        return cv2.rotate(t, cv2.ROTATE_90_CLOCKWISE)
    if deg == 180:
        return cv2.rotate(t, cv2.ROTATE_180)
    if deg == 270:
        return cv2.rotate(t, cv2.ROTATE_90_COUNTERCLOCKWISE)
    return t


# Cross-template dedup parameters (this DEBUG path only — not match thresholds).
# The centre-distance limit is deliberately ~1 template width — enough to collapse
# the same fixture found by several templates/rotations, but far below the plan's
# fixture-to-fixture spacing, so genuinely distinct grid fixtures are never merged.
_LIGHT_DEDUPE_IOU = 0.15   # boxes overlapping ≥ this are the same fixture…
_LIGHT_DEDUPE_DIST = 1.30  # …or whose centres sit within this × the two boxes'
                           #    mean side (a point-like fixture), gated by…
_LIGHT_DEDUPE_SIM = 0.40   # …template similarity when the two crops differ


def _template_similarity(a: np.ndarray | None, b: np.ndarray | None) -> float:
    """NCC similarity of two template crops (resized to a common size), used to
    confirm that two spatially-coincident detections from *different* templates
    are the same symbol before collapsing them."""
    if a is None or b is None:
        return 0.0
    try:
        h = min(a.shape[0], b.shape[0])
        w = min(a.shape[1], b.shape[1])
        if h < 4 or w < 4:
            return 0.0
        ra = cv2.resize(a, (w, h))
        rb = cv2.resize(b, (w, h))
        return float(cv2.matchTemplate(ra, rb, cv2.TM_CCOEFF_NORMED).max())
    except Exception:
        return 0.0


def _cross_template_dedupe(
    all_dets: list[tuple[int, tuple]], templates: dict[str, np.ndarray]
) -> list[tuple[int, tuple, int]]:
    """Collapse detections of the SAME physical fixture produced by different
    lighting templates / rotations into one representative each.

    Two detections on the same page are merged when their boxes overlap
    (IoU ≥ ``_LIGHT_DEDUPE_IOU``) OR their centres are within
    ``_LIGHT_DEDUPE_DIST`` × the smaller box's mean side AND the two source
    templates are similar (same template, or NCC ≥ ``_LIGHT_DEDUPE_SIM``). The
    highest-confidence detection is kept as the representative. Returns
    ``(page, detection, merged_variant_count)`` tuples."""
    by_page: dict[int, list[tuple]] = {}
    for pg, d in all_dets:
        by_page.setdefault(pg, []).append(d)

    reps: list[tuple[int, tuple, int]] = []
    for pg, dets in by_page.items():
        order = sorted(range(len(dets)), key=lambda i: dets[i][5], reverse=True)
        used = [False] * len(dets)
        for ii in order:
            if used[ii]:
                continue
            used[ii] = True
            di = dets[ii]
            bi = (di[1], di[2], di[3], di[4])
            ci = (di[1] + di[3] / 2.0, di[2] + di[4] / 2.0)
            members = 1
            for jj in order:
                if used[jj]:
                    continue
                dj = dets[jj]
                bj = (dj[1], dj[2], dj[3], dj[4])
                cj = (dj[1] + dj[3] / 2.0, dj[2] + dj[4] / 2.0)
                dist = ((ci[0] - cj[0]) ** 2 + (ci[1] - cj[1]) ** 2) ** 0.5
                ref = 0.5 * ((di[3] + di[4]) / 2.0 + (dj[3] + dj[4]) / 2.0)
                near = dist <= _LIGHT_DEDUPE_DIST * max(1.0, ref)
                if near and di[7] != dj[7]:
                    near = _template_similarity(
                        templates.get(di[7]), templates.get(dj[7])
                    ) >= _LIGHT_DEDUPE_SIM
                if _iou(bi, bj) >= _LIGHT_DEDUPE_IOU or near:
                    used[jj] = True
                    members += 1
            reps.append((pg, di, members))
    return reps


def _match_lighting_templates(
    document: Document,
    lighting_templates: dict[str, np.ndarray],
    threshold: float,
    legend_index: int | None,
    debug=None,
) -> list[tuple[int, tuple]]:
    """Rotation-normalised matcher over the lighting template group only.

    Independent of the electrical matcher; returns ``(page_number, detection)``
    tuples for inspection/debug and NEVER mutates production detections. Reuses
    the exact quality filters used by the electrical matcher (threshold, peaks,
    scales, NMS) — nothing is tuned."""
    if cv2 is None or not lighting_templates:
        logger.info("lighting matcher | 0 lighting templates → skipped")
        return []

    name_thr = _threshold_for("light fixture", threshold)
    all_dets: list[tuple[int, tuple]] = []
    raw_total = mt_calls = pages_proc = 0
    overlay_done = False

    for page in document.unique_pages:
        if page.index == legend_index or not page.is_template_candidate:
            continue
        try:
            gray = _to_gray(page.image)
        except Exception:
            continue
        pages_proc += 1
        overlay = page.image.copy() if (debug is not None and not overlay_done) else None

        page_dets: list = []
        for name, tmpl in lighting_templates.items():
            for deg in _LIGHT_ROTATIONS:
                rt = _rotate_template(tmpl, deg)
                for sc in _SCALES:
                    t = rt if sc == 1.0 else _resize(rt, sc)
                    if t is None:
                        continue
                    th, tw = t.shape[:2]
                    if th < 4 or tw < 4 or th >= gray.shape[0] or tw >= gray.shape[1]:
                        continue
                    try:
                        res = cv2.matchTemplate(gray, t, cv2.TM_CCOEFF_NORMED)
                        mt_calls += 1
                    except cv2.error:
                        continue
                    for (x, y, conf) in _peaks(res, name_thr, tw, th, limit=_PEAK_LIMIT):
                        page_dets.append(("light fixture", x, y, tw, th, conf, deg, name))
        raw_total += len(page_dets)
        kept = _nms(page_dets, _NMS_IOU)
        all_dets.extend((page.number, d) for d in kept)

        if overlay is not None:
            for d in kept:
                x, y, tw, th = d[1], d[2], d[3], d[4]
                cv2.rectangle(overlay, (x, y), (x + tw, y + th), (255, 140, 0), 2)
            debug.image("lighting_matches.png", overlay)
            overlay_done = True
        logger.debug(
            "lighting page %d | raw=%d nms=%d", page.number, len(page_dets), len(kept)
        )

    kept_total = len(all_dets)                       # after per-template NMS
    nms_removed = raw_total - kept_total

    # --- Cross-template deduplication (second pass) ----------------------- #
    # Per-template NMS only removes near-identical boxes; the SAME physical
    # fixture is still detected by several template variants and rotations whose
    # boxes differ enough in size/offset to survive IoU-NMS. Collapse those into
    # one detection per fixture using IoU + centre distance + template
    # similarity; the highest-confidence detection is the representative.
    fixtures = _cross_template_dedupe(all_dets, lighting_templates)
    fixture_total = len(fixtures)

    confs = sorted(d[5] for _pg, d, _m in fixtures)
    dist: dict[str, int] = {}
    for c in confs:
        lo = int(c / 0.05) * 0.05
        key = f"{lo:.2f}-{lo + 0.05:.2f}"
        dist[key] = dist.get(key, 0) + 1
    rot_dist: dict[int, int] = {}
    for _pg, d, _m in fixtures:
        rot_dist[d[6]] = rot_dist.get(d[6], 0) + 1

    logger.info(
        "lighting matcher | templates_processed=%d pages=%d matchTemplate_calls=%d "
        "(threshold=%.2f rotations=%s)",
        len(lighting_templates), pages_proc, mt_calls, name_thr, _LIGHT_ROTATIONS,
    )
    logger.info(
        "lighting matcher | raw_peaks=%d -> per_template_nms=%d (removed=%d) "
        "-> cross_template_dedup=%d physical fixture(s)",
        raw_total, kept_total, nms_removed, fixture_total,
    )
    if confs:
        mean = sum(confs) / len(confs)
        logger.info(
            "lighting matcher | fixture confidence min=%.3f mean=%.3f max=%.3f | "
            "distribution=%s | by_rotation=%s",
            confs[0], mean, confs[-1], dist, rot_dist,
        )
    else:
        logger.info("lighting matcher | no matches above threshold")

    if debug is not None:
        debug.json("lighting_detections.json", [
            {"page": pg, "name": d[0], "x": int(d[1]), "y": int(d[2]),
             "w": int(d[3]), "h": int(d[4]), "confidence": round(float(d[5]), 4),
             "rotation": int(d[6]), "template": d[7], "merged_variants": m}
            for pg, d, m in fixtures
        ])

    # Returned for inspection only — the caller MUST NOT merge these.
    return fixtures


def match_templates(
    document: Document, legend: LegendResult, debug=None, status: dict | None = None,
    pdf_path: str | None = None, library=None, prior_lib: dict | None = None,
    consultant_library=None, consultant_id: str | None = None,
    feedback=None, vocabulary=None, identities_out: dict | None = None,
    scope=None,
) -> list[SymbolDetection]:
    def _mark(state: str) -> None:
        if status is not None:
            status["template"] = state

    settings = get_settings()
    if cv2 is None or legend.page_index is None:
        _mark("unavailable" if cv2 is None else "no_legend")
        return []

    gen0 = time.perf_counter()
    legend_page = document.pages[legend.page_index]
    # pdf_path is used ONLY by the legend OCR-recovery path (to re-render the
    # legend page at a higher DPI); it does not affect template matching.
    # Persistent symbol library (self-learning only): load prior knowledge so
    # this drawing benefits from earlier projects, then record what it learns.
    # STEP 1 — the pipeline loads the library once per request and injects the
    # SAME instance (and its snapshot) here, so it is never re-loaded per page.
    # When called directly (e.g. tests) with no injection, fall back to building
    # one, preserving the previous standalone behaviour exactly.
    legend_text_source = "embedded"
    resolver_seed = None
    if settings.self_learning:
        from app.services.symbol_library import SymbolLibrary
        if library is None:
            library = SymbolLibrary(settings.symbol_library_dir)
        if prior_lib is None:
            prior_lib = library.load()
        resolver_seed = prior_lib.get("alias_index")
        if prior_lib.get("symbols"):
            logger.info("symbol library | loaded %d prior symbol(s) as seed",
                        len(prior_lib["symbols"]))
    else:
        library = prior_lib = None

    learned_meta: dict = {}
    # ``template_identities`` maps template key -> the legend row it was cut from.
    # It is populated for LEGEND-derived templates only; every other source
    # (fallback bank, global library, consultant, human exemplar, plan-learned)
    # registers itself below with its own ``template_source`` and no legend id, so a
    # detection is never given an identity it did not come from.
    template_identities: dict[str, dict] = {}
    templates = _build_templates(
        legend_page, legend, debug, pdf_path=pdf_path,
        learned_out=learned_meta, resolver_seed=resolver_seed,
        vocabulary=vocabulary, identities_out=template_identities,
        uncollapse=bool(settings.self_learning and settings.legend_symbol_templates),
    )
    if library is not None and learned_meta:
        library.record(
            learned_meta, templates,
            project=getattr(document, "project_name", "") or "unknown",
        )
    # Stage 4a — quality-validate every extracted template before matching; only
    # discriminative electrical-symbol crops proceed to cv2.matchTemplate.
    templates = _validate_templates(templates, debug)
    # Self-learning: names whose learned symbol is still a CANDIDATE (unknown /
    # unverified). Empty on the OFF path → dynamic-matching code below is inert.
    candidate_names = {
        name for name, meta in learned_meta.items()
        if name in templates and meta.get("status") == "candidate"
    }

    # CHANGE 1 (Sprint-2) — canonical template fallback bank. When the legend
    # yields no usable templates (a consultant whose legend can't be parsed into
    # symbol rows), supply the bundled canonical crops as an alternative SOURCE.
    # They pass through the IDENTICAL validation gate below and the matching
    # logic is unchanged — this only replaces an empty template set. Restricted
    # to the drawing's effective vocabulary so no exotic classes are introduced.
    # Sprint 2.6 — electrical scope guard. Every supply route BELOW this point
    # introduces electrical templates that did not come from THIS drawing's legend
    # (the bundled bank, the global library, a consultant store). On a document that
    # does not establish electrical scope they are pure false positives, so they are
    # refused outright rather than filtered afterwards.
    supply_allowed = True
    scope_block = ""
    if scope is not None and get_settings().electrical_scope_guard:
        # Document-level permission is NOT sufficient. A MIXED set is permitted at
        # the document level yet may allow electrical templates on NO page — the
        # measured plumbing set scores MIXED (plumbing 318 vs electrical 73) with
        # 0 of 40 pages electrical. Supply is therefore refused unless at least one
        # page positively allows it, and the matching loop below additionally skips
        # every page that does not.
        pages_allowed = [pg.number for pg in document.unique_pages
                         if scope.page_allows_electrical(pg.number)]
        supply_allowed = bool(getattr(scope, "fallback_allowed", True)) and bool(
            pages_allowed)
        scope_block = getattr(scope, "block_reason", "") or ""
        if not supply_allowed:
            logger.warning(
                "template matching | ELECTRICAL SUPPLY REFUSED — %s. The legend's own "
                "templates (%d) are still used; bank / library / consultant supply is "
                "blocked.", scope_block or "document scope not electrical",
                len(templates))

    fallback_used = False
    if not templates and supply_allowed:
        bank = _fallback_bank_templates(set(legend.canonical_vocabulary()))
        if bank:
            logger.info(
                "template matching: legend produced 0 usable templates — "
                "falling back to canonical bank (%d candidate(s))", len(bank),
            )
            templates = _validate_templates(bank, debug)
            fallback_used = bool(templates)
            for _k in templates:
                template_identities.setdefault(_k, {
                    "template_key": _k, "template_source": "bank",
                    "legend_symbol_id": "", "ambiguous": False})

    # Phase-5 STEP 2/3 — CONSULTANT-specific templates are the HIGHEST-priority
    # supplementary source (Consultant → Global → Bank). Added BEFORE the global
    # supply so that, for a given name, the consultant crop wins (setdefault
    # never overrides an earlier key). Gated by ``consultant_learning`` (default
    # OFF) so existing benchmarks are byte-identical; an empty consultant store
    # supplies nothing regardless of the flag.
    if (
        settings.consultant_learning
        and consultant_library is not None
        and consultant_id
        and supply_allowed
    ):
        vocab_c = {v.lower() for v in legend.canonical_vocabulary()}
        supplied_c: dict[str, np.ndarray] = {}
        for name, meta in consultant_library.symbols(consultant_id).items():
            if name in templates:
                continue
            if meta.get("status") not in ("verified", "production"):
                continue
            if vocab_c and name.lower() not in vocab_c:
                continue
            crops = consultant_library.templates_for(consultant_id, name)
            if crops:
                # FEATURE 2 — supply the highest-quality crop first (falls back
                # to the first crop if the optimizer has no stats yet).
                best = None
                try:
                    from app.services import template_optimizer as _opt
                    best = _opt.best_consultant_crop(consultant_library, consultant_id, name)
                except Exception:
                    best = None
                supplied_c[name] = best if best is not None else crops[0]
        if supplied_c:
            supplied_c = _validate_templates(supplied_c, debug)
            for k, v in supplied_c.items():
                if k not in templates:
                    template_identities.setdefault(k, {
                        "template_key": k, "template_source": "consultant",
                        "legend_symbol_id": "", "ambiguous": False})
                templates.setdefault(k, v)
            if supplied_c:
                logger.info(
                    "consultant library | supplied %d stored template(s) for "
                    "consultant %r: %s", len(supplied_c), consultant_id,
                    list(supplied_c.keys()),
                )

    # STEP 7 (self-learning; default OFF) — supply STORED library templates as an
    # ADDITIONAL candidate source. Only APPROVED (verified/production) symbols in
    # this drawing's effective vocabulary that the legend did NOT already produce
    # are added, and they pass through the IDENTICAL validation + matching + NMS
    # path below (no new matcher, no threshold change). Gated by
    # ``symbol_library_template_supply`` so the regression baselines are
    # byte-identical unless the operator deliberately opts in.
    if (
        settings.self_learning
        and settings.symbol_library_template_supply
        and library is not None
        and prior_lib
        and supply_allowed
    ):
        vocab = {v.lower() for v in legend.canonical_vocabulary()}
        supplied: dict[str, np.ndarray] = {}
        for canon, meta in prior_lib.get("symbols", {}).items():
            if canon in templates:
                continue
            if meta.get("status") not in ("verified", "production"):
                continue
            if vocab and canon.lower() not in vocab:
                continue
            crops = library.templates_for(canon)
            if crops:
                # FEATURE 2 — supply the highest-quality crop first.
                best = None
                try:
                    from app.services import template_optimizer as _opt
                    best = _opt.best_global_crop(library, canon)
                except Exception:
                    best = None
                supplied[canon] = best if best is not None else crops[0]
        if supplied:
            supplied = _validate_templates(supplied, debug)
            for k, v in supplied.items():
                if k not in templates:
                    template_identities.setdefault(k, {
                        "template_key": k, "template_source": "library",
                        "legend_symbol_id": "", "ambiguous": False})
                templates.setdefault(k, v)
            if supplied:
                logger.info(
                    "symbol library | supplied %d stored template(s) as "
                    "candidate source: %s", len(supplied), list(supplied.keys()),
                )

    # --- Human-verified exemplars: the TOP-priority template source --------- #
    # Requirement 14's first rank. Two things make a human exemplar different from
    # every other supplementary source above, and both are deliberate:
    #
    #   * it OVERRIDES rather than ``setdefault``s. The other sources must not
    #     displace a legend-extracted template, but a crop a person drew around
    #     the real glyph is ground truth for that class — that is precisely what
    #     "the corrected crop must be used next run" means (requirement 13). The
    #     swap is logged so it is never invisible.
    #   * it is NOT gated on the drawing's legend vocabulary. A human approval IS
    #     project evidence, so a symbol learned on one drawing can be found on the
    #     next even when that drawing's legend never names it (requirement 3's
    #     "works across different PDFs"). Vision containment is untouched: this
    #     only supplies a CROP to the same matcher + validation + NMS path, and
    #     Vision still cannot create a counted detection.
    #
    # Only exemplars a human actually committed are used, so an empty feedback
    # store supplies nothing and the matcher behaves exactly as before.
    human_supplied: set[str] = set()
    if feedback is not None and getattr(feedback, "exemplars", None):
        human: dict[str, np.ndarray] = {}
        for canon in sorted(feedback.positive_classes()):
            crop = None
            for rec in feedback.positives_for(canon):
                if not rec.get("human_verified"):
                    continue
                crop = feedback.crop(rec)
                if crop is not None:
                    break
            if crop is None:
                continue
            human[canon] = crop
        if human:
            human = _validate_templates(human, debug)
        for name, crop in human.items():
            if name in templates:
                logger.info(
                    "human feedback | %r: replacing the %s template with the "
                    "human-verified exemplar (ground truth outranks it)",
                    name, "legend/bank" if not fallback_used else "fallback")
            # A human exemplar REPLACES the crop but must not overwrite the legend
            # identity of the class it belongs to — the operator approved an instance
            # of that legend symbol, not a new one.
            template_identities.setdefault(name, {
                "template_key": name, "template_source": "human_exemplar",
                "legend_symbol_id": "", "ambiguous": False})
            templates[name] = crop
            human_supplied.add(name)
        if human:
            logger.info(
                "human feedback | supplied %d human-verified exemplar(s) as the "
                "highest-priority template source: %s",
                len(human), sorted(human))

    # Multi-source generation — build the SUPPLEMENTARY (e.g. lighting) template
    # group from the non-primary graphical sources legend detection discovered
    # (rotation-aware, SYMBOL-column only). It is generated as a SEPARATE group
    # and intentionally NOT merged into `templates` and NOT matched here — this
    # phase only generates it; wiring it into the matcher is a later phase.
    lighting_templates = _build_supplementary_templates(document, legend, debug)
    logger.info(
        "lighting template group | generated=%d (not merged / not matched) | %s",
        len(lighting_templates), list(lighting_templates.keys()),
    )
    if identities_out is not None:
        identities_out.update(template_identities)
        identities_out["__supply__"] = {
            "template_key": "__supply__", "template_source": "meta",
            "electrical_supply_allowed": supply_allowed,
            "scope_block_reason": scope_block,
            "legend_templates": sum(
                1 for k, v in template_identities.items()
                if (v or {}).get("template_source") == "legend"),
            "non_legend_templates": sum(
                1 for k, v in template_identities.items()
                if (v or {}).get("template_source") not in ("legend", None)),
        }
    if debug is not None:
        debug.json("template_identities.json", {
            "note": ("legend row each template was cut from; 'ambiguous' means "
                     "several legend rows collapsed onto this template key"),
            "templates": template_identities,
        })
    if debug is not None:
        for k, crop in lighting_templates.items():
            safe = k.replace(" ", "_").replace("/", "_").replace("#", "n").replace(
                "[", "").replace("]", "")
            debug.image(f"lighting_tmpl_{safe}.png", crop)

    gen_ms = (time.perf_counter() - gen0) * 1000.0
    if not templates:
        _mark("none")
        logger.info("template matching: 0 templates → skipped (gen %.1f ms)", gen_ms)
        return []
    _mark("fallback" if fallback_used else "ok")

    threshold = settings.template_match_threshold
    detections: list[SymbolDetection] = []
    mt_calls = 0
    match_ms = 0.0
    overlay_done = False

    logger.info(
        "template matching | adaptive thresholds (default=%.2f): %s",
        threshold,
        {name: _threshold_for(
            (template_identities.get(name) or {}).get("legacy_class") or name,
            threshold) for name in templates},
    )

    # Stage 3b — page filtering. Template matching now runs only on drawing/plan
    # sheets (Page.is_template_candidate). Every page's decision is logged and
    # skipped pages are tallied by reason. The matching algorithm is unchanged;
    # only *which* pages are visited differs.
    total_pages = len(document.unique_pages)
    candidate_pages = 0
    processed_pages = 0
    skip_reasons: dict[str, int] = {
        "Legend": 0, "Specification": 0, "Forms": 0,
        "Schedule": 0, "Cover": 0, "Other": 0,
    }

    def _skip_bucket(ptype: str) -> str:
        return {
            "LEGEND": "Legend",
            "SPECIFICATION": "Specification",
            "GENERAL_NOTES": "Specification",
            "SCHEDULE": "Schedule",
            "FORMS": "Forms",
            "ENERGY_COMPLIANCE": "Forms",
            "COVER": "Cover",
            "INDEX": "Cover",
        }.get(ptype, "Other")

    for page in document.unique_pages:
        is_legend = page.index == legend.page_index
        ptype = "LEGEND" if is_legend else (page.page_type or "OTHER")
        candidate = (not is_legend) and page.is_template_candidate
        # Per-page discipline scope (requirement 10): in a MIXED document only the
        # pages with positive electrical evidence may be matched, so an electrical
        # sheet inside a multi-discipline set still works while a plumbing sheet in
        # the same set is not given electrical symbols.
        if (candidate and scope is not None and get_settings().electrical_scope_guard
                and not scope.page_allows_electrical(page.number)):
            logger.info("template matching | page %d SKIPPED — page scope is not "
                        "electrical", page.number)
            candidate = False
        logger.info(
            "\n%s\nPage %d\nType: %s\nTemplate Matching: %s\n%s",
            "-" * 48, page.number, ptype, "YES" if candidate else "SKIPPED",
            "-" * 48,
        )
        if not candidate:
            skip_reasons[_skip_bucket(ptype)] += 1
            continue
        candidate_pages += 1
        try:
            gray = _to_gray(page.image)
        except Exception:
            continue
        processed_pages += 1
        overlay = page.image.copy() if (debug is not None and not overlay_done) else None

        p0 = time.perf_counter()
        page_dets: list = []
        for name, tmpl in templates.items():
            # Adaptive per-family threshold. Looked up by the LEGACY CLASS so that
            # un-collapsing a family into per-row templates does not silently move
            # every one of them onto the global default threshold.
            name_thr = _threshold_for(
                (template_identities.get(name) or {}).get("legacy_class") or name,
                threshold)
            for sc in _SCALES:
                t = tmpl if sc == 1.0 else _resize(tmpl, sc)
                if t is None:
                    continue
                th, tw = t.shape[:2]
                if th < 4 or tw < 4 or th >= gray.shape[0] or tw >= gray.shape[1]:
                    continue
                try:
                    res = cv2.matchTemplate(gray, t, cv2.TM_CCOEFF_NORMED)
                    mt_calls += 1
                except cv2.error:
                    continue
                for (x, y, conf) in _peaks(res, name_thr, tw, th, limit=_PEAK_LIMIT):
                    page_dets.append((name, x, y, tw, th, conf))
        kept = _nms(page_dets, _NMS_IOU)
        match_ms += (time.perf_counter() - p0) * 1000.0

        for (name, x, y, tw, th, conf) in kept:
            detections.append(
                SymbolDetection(
                    name=name,
                    page=page.number,
                    bbox=BoundingBox(x=float(x), y=float(y), w=float(tw), h=float(th)),
                    confidence=min(float(conf), 0.99),
                    source="template",
                    # Inherited from the template AT CREATION TIME — the whole point
                    # of this sprint. No post-hoc string matching.
                    legend_symbol_id=(template_identities.get(name) or {}).get(
                        "legend_symbol_id", ""),
                )
            )
            if overlay is not None:
                cv2.rectangle(overlay, (x, y), (x + tw, y + th), (0, 180, 0), 2)

        logger.debug(
            "template page %d | raw=%d nms=%d", page.number, len(page_dets), len(kept)
        )
        if overlay is not None:
            debug.image("template_matches.png", overlay)
            overlay_done = True

    logger.info(
        "template matching | templates=%d pages=%d matchTemplate_calls=%d "
        "detections=%d | gen=%.1fms match=%.1fms total=%.1fms",
        len(templates), processed_pages, mt_calls, len(detections),
        gen_ms, match_ms, gen_ms + match_ms,
    )
    logger.info(
        "\nTemplate Matching Summary\n"
        "  Total Pages     : %d\n"
        "  Candidate Pages : %d\n"
        "  Skipped Pages   : %d\n"
        "  Pages Processed : %d\n"
        "  Reason For Skip:\n"
        "    Legend        : %d\n"
        "    Specification : %d\n"
        "    Forms         : %d\n"
        "    Schedule      : %d\n"
        "    Cover         : %d\n"
        "    Other         : %d",
        total_pages, candidate_pages, total_pages - candidate_pages, processed_pages,
        skip_reasons["Legend"], skip_reasons["Specification"], skip_reasons["Forms"],
        skip_reasons["Schedule"], skip_reasons["Cover"], skip_reasons["Other"],
    )

    # Parallel lighting matcher — runs AFTER the electrical matcher above and is
    # completely independent of it. Its detections are logged / written to debug
    # only and are deliberately DISCARDED here: they are NOT appended to
    # `detections`, so production counts and the electrical output are unchanged.
    _match_lighting_templates(
        document, lighting_templates, threshold, legend.page_index, debug
    )

    # Sprint-2 regression fix — fallback over-match suppression (FALLBACK ONLY).
    # Bank templates are generic (built from a different consultant, low glyph
    # complexity) so on dense sheets one crop can fire hundreds of times. This is
    # a drawing-dependent behaviour — the SAME template is fine elsewhere — so
    # the guard is an adaptive, per-template, per-drawing match-density check
    # (a stricter validation stage that legend templates never undergo). A
    # fallback template whose post-NMS matches exceed the abnormal per-page cap
    # on any single page is judged non-discriminative for THIS drawing and its
    # detections are dropped. Legend-template runs are never touched; global
    # thresholds and the matching algorithm are unchanged.
    if fallback_used and detections:
        cap = settings.fallback_max_matches_per_page
        per_page_count: dict[tuple[str, int], int] = {}
        for d in detections:
            key = (d.name, d.page)
            per_page_count[key] = per_page_count.get(key, 0) + 1
        max_per_page: dict[str, int] = {}
        for (name, _page), c in per_page_count.items():
            max_per_page[name] = max(max_per_page.get(name, 0), c)
        over = {name for name, m in max_per_page.items() if m > cap}
        if over:
            before_n = len(detections)
            detections = [d for d in detections if d.name not in over]
            logger.warning(
                "fallback over-match suppression | cap=%d/page | suppressed "
                "non-discriminative template(s) %s (peak/page=%s) | detections "
                "%d -> %d | retained %s",
                cap, sorted(over),
                {n: max_per_page[n] for n in sorted(over)},
                before_n, len(detections),
                sorted(set(max_per_page) - over),
            )
            _mark("fallback" if detections else "none")

    # --- Plan-symbol learning (template SUPPLY) --------------------------- #
    # The generic/legend template may mis-size or mis-style what the consultant
    # actually draws. Learn a template FROM the plan symbols already detected and
    # keep it only when it strictly out-recalls the current template WITHOUT
    # tripping the same discriminativeness guard. Runs ONLY on fallback classes
    # that survived suppression, so legend-template drawings (North Face) and
    # vector-only drawings whose bank templates were all suppressed (a941675 →
    # detections empty here) are never touched. Consultant-agnostic; no tuning.
    if settings.plan_symbol_learning and fallback_used and detections:
        by_class: dict[str, list] = {}
        for d in detections:
            by_class.setdefault(d.name, []).append(d)
        cap = settings.fallback_max_matches_per_page
        learned: dict[str, np.ndarray] = {}
        for name, ds in by_class.items():
            crop = _plan_learn_template(document, ds, legend.page_index)
            if crop is None:
                continue
            ok, why, _m = _validate_template(name, crop)
            if not ok:
                logger.info("plan-learn | class=%-16s learned crop REJECTED by "
                            "validation (%s) — keep current", name, why)
                continue
            learned[name] = crop
        if learned:
            plan_dets = _match_on_plan_pages(
                document, learned, legend.page_index, threshold,
                identities=template_identities,
            )
            plan_by_class: dict[str, list] = {}
            for d in plan_dets:
                plan_by_class.setdefault(d.name, []).append(d)
            logger.info("\n%s\nPlan-Symbol Learning Report\n%s", "=" * 48, "=" * 48)
            logger.info("%-16s %8s %8s %10s  %s",
                        "Class", "Legend", "Plan", "Chosen", "Reason")
            for name in sorted(learned):
                cur = by_class.get(name, [])
                pl = plan_by_class.get(name, [])
                # discriminativeness: peak matches on any single page
                def _peak_pp(dd):
                    pp: dict[int, int] = {}
                    for d in dd:
                        pp[d.page] = pp.get(d.page, 0) + 1
                    return max(pp.values()) if pp else 0
                cur_n, pl_n = len(cur), len(pl)
                pl_peak = _peak_pp(pl)
                # Choose the plan template only when it recalls MORE and stays
                # within the same per-page discriminativeness cap the fallback
                # bank is held to (no new threshold introduced). Otherwise the
                # current template "performs better" on FP and is kept.
                if pl_n > cur_n and pl_peak <= cap:
                    detections = [d for d in detections if d.name != name] + pl
                    chosen, reason = "PLAN", (
                        f"recall {pl_n}>{cur_n}, peak/pg {pl_peak}<=cap {cap}")
                else:
                    chosen, reason = "legend", (
                        f"recall {pl_n}<= {cur_n}" if pl_n <= cur_n
                        else f"over-match peak/pg {pl_peak}>cap {cap}")
                logger.info("%-16s %8d %8d %10s  %s",
                            name, cur_n, pl_n, chosen, reason)
            _mark("fallback" if detections else "none")

    # Human exemplars get the SAME discriminativeness guard the fallback bank and
    # the candidate templates are held to. A crop a person drew is ground truth
    # for what the symbol LOOKS like, but it can still be a low-complexity glyph
    # (a dot, a plain square) that fires everywhere on a dense sheet — and a human
    # approval must not become a licence to inflate a count. Over the per-page cap
    # on any single page, the exemplar is judged non-discriminative for THIS
    # drawing and its detections are dropped, exactly as for a bank template.
    if human_supplied and detections:
        cap = settings.fallback_max_matches_per_page
        per_pp: dict[tuple[str, int], int] = {}
        for d in detections:
            if d.name in human_supplied:
                per_pp[(d.name, d.page)] = per_pp.get((d.name, d.page), 0) + 1
        peak: dict[str, int] = {}
        for (name, _pg), c in per_pp.items():
            peak[name] = max(peak.get(name, 0), c)
        over = {n for n, m in peak.items() if m > cap}
        if over:
            before_n = len(detections)
            detections = [d for d in detections if d.name not in over]
            logger.warning(
                "human feedback | exemplar over-match suppression cap=%d/page | "
                "suppressed non-discriminative exemplar(s) %s (peak/page=%s) | "
                "detections %d -> %d",
                cap, sorted(over), {n: peak[n] for n in sorted(over)},
                before_n, len(detections))

    # --- Dynamic matching: multi-feature verification (self-learning) ----- #
    # Candidate (unknown) templates are FP-prone under pure NCC, so every one of
    # their detections is re-checked with shape evidence (CC agreement + Hu /
    # matchShapes + ink density), and the SAME per-page discriminativeness cap the
    # bank is held to is applied to them. Production-template detections are never
    # touched; ``candidate_names`` is empty on the OFF path, so this is inert then.
    if candidate_names and detections:
        before = len(detections)
        detections = _verify_candidate_detections(
            document, detections, templates, candidate_names, legend.page_index
        )
        # discriminative suppression, extended to candidate templates
        cap = settings.fallback_max_matches_per_page
        peak: dict[str, int] = {}
        per_pp: dict[tuple[str, int], int] = {}
        for d in detections:
            if d.name in candidate_names:
                per_pp[(d.name, d.page)] = per_pp.get((d.name, d.page), 0) + 1
        for (name, _pg), c in per_pp.items():
            peak[name] = max(peak.get(name, 0), c)
        over = {n for n, m in peak.items() if m > cap}
        if over:
            detections = [d for d in detections
                          if d.name not in over or d.name not in candidate_names]
            logger.info(
                "dynamic matching | candidate over-match suppression cap=%d/page "
                "| suppressed %s (peak/page=%s)",
                cap, sorted(over), {n: peak[n] for n in sorted(over)},
            )
        logger.info("dynamic matching | candidate detections %d -> %d "
                    "(shape-verify + suppression)", before, len(detections))

    return detections
