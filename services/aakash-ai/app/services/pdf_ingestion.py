"""Stage 1 — PDF ingestion.

Opens the PDF once with PyMuPDF, renders every page to a NumPy RGB image at a
configurable DPI, and computes hashes used to:
  * skip blank pages
  * cache/skip duplicate pages (exact + near-duplicate)

Vector drawing data is also pulled here (line/curve/rect primitives) so the
vector matcher does not need to re-open the document.
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any

import numpy as np

from app.config import get_settings
from app.utils.imaging import is_blank, page_hash, perceptual_hash, hamming

try:
    import fitz  # PyMuPDF
except Exception:  # pragma: no cover - import guard
    fitz = None

# Below this many characters of embedded text a kept page is treated as a
# raster / scanned sheet and handed to OCR to recover its text + word boxes.
_OCR_MIN_CHARS = 20


@dataclass
class Page:
    index: int  # 0-based
    number: int  # 1-based (human)
    width: float  # PDF points
    height: float
    image: np.ndarray  # rendered RGB
    scale: float  # pixels per PDF point
    text: str = ""
    drawings: list[dict[str, Any]] = field(default_factory=list)
    # word boxes in PDF points: (x0, y0, x1, y1, word) — used to label glyphs
    words: list[tuple[float, float, float, float, str]] = field(default_factory=list)
    sha: str = ""
    phash: str = ""
    blank: bool = False
    duplicate_of: int | None = None  # index of the page this duplicates
    # Sheet classification support (populated during ingestion; used only to
    # decide *whether* template matching runs on this page — see
    # ``is_template_candidate``). No detection algorithm or output depends on it.
    title_text: str = ""      # largest descriptive text band (the sheet title)
    page_type: str = ""       # app.services.page_classifier.PageType value

    @property
    def is_template_candidate(self) -> bool:
        """True when this sheet is a drawing/plan that should undergo template
        matching. Schematic sheets (riser / single-line) are included only when
        ``template_match_schematics`` is enabled. Non-drawing sheets (legend,
        specification, schedules, forms, cover, index, …) return False."""
        from app.services.page_classifier import is_candidate_type

        return is_candidate_type(
            self.page_type,
            include_schematics=get_settings().template_match_schematics,
        )


@dataclass
class Document:
    project_name: str
    page_count: int
    pages: list[Page] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)

    @property
    def unique_pages(self) -> list[Page]:
        return [p for p in self.pages if not p.blank and p.duplicate_of is None]


def _apply_ocr(page: Page) -> bool:
    """Recover text + word boxes for a raster sheet via OCR.

    Populates ``page.text`` and ``page.words`` (converting OCR pixel boxes back
    to PDF points so they line up with vector/word geometry) so legend
    detection, template matching, glyph labelling and schedule mining all have
    something to work on. Returns ``True`` when OCR actually supplied text; a
    cheap no-op (returns ``False``) when OCR is unavailable or finds nothing.
    """
    from app.services import ocr_engine

    # No ocr_engine.ocr_available() pre-check (CHANGE): it resolves the backend
    # directly on this thread with no timeout, which can stall for minutes (see
    # ocr_image_with_timeout's docstring). Hard wall-clock budget instead: a
    # naked ocr_image() call has no bound and can hang this request thread
    # forever if the backend stalls on this page's raster.
    # ocr_image_with_timeout() resolves the backend AND runs recognition inside
    # a guarded subprocess, so it degrades to [] on "no backend" or on timeout —
    # never hangs.
    tokens = ocr_engine.ocr_image_with_timeout(
        page.image, get_settings().ocr_timeout_seconds
    )
    if not tokens:
        return False

    scale = page.scale or 1.0
    words: list[tuple[float, float, float, float, str]] = []
    texts: list[str] = []
    for t in tokens:
        text = str(t.get("text", "")).strip()
        if not text:
            continue
        bx, by, bw, bh = t.get("bbox", [0.0, 0.0, 0.0, 0.0])
        words.append((bx / scale, by / scale, (bx + bw) / scale, (by + bh) / scale, text))
        texts.append(text)
    if not words:
        return False
    page.words = words
    page.text = "\n".join(texts)
    return True


def _title_band(fpage) -> str:
    """Text of the largest descriptive spans on a page — i.e. the sheet title.

    The single biggest token is normally the sheet number; the title sits just
    below it. Numbers-only tokens are dropped so the classifier keeps the words
    (``POWER PLAN``, ``ELECTRICAL SPECIFICATIONS``, …) rather than ``E5.1``.
    Read-only text extraction; not OCR."""
    try:
        d = fpage.get_text("dict")
    except Exception:
        return ""
    spans: list[tuple[float, str]] = []
    for b in d.get("blocks", []):
        for l in b.get("lines", []):
            for s in l.get("spans", []):
                t = s.get("text", "").strip()
                if t:
                    spans.append((float(s.get("size", 0.0)), t))
    if not spans:
        return ""
    mx = max(sz for sz, _ in spans)
    band = [
        t for sz, t in spans
        if sz >= 0.40 * mx and not re.fullmatch(r"[A-Za-z]?\d+(\.\d+)?", t)
    ]
    return " ".join(band)


def _project_name(doc, fallback: str) -> str:
    try:
        meta = doc.metadata or {}
        title = (meta.get("title") or "").strip()
        if title:
            return title
    except Exception:
        pass
    # fall back to first non-empty text line of page 1
    try:
        text = doc[0].get_text("text")
        for line in text.splitlines():
            line = line.strip()
            if len(line) > 3:
                return line[:120]
    except Exception:
        pass
    return fallback


def ingest_pdf(path: str, fallback_name: str = "Untitled Drawing") -> Document:
    if fitz is None:
        raise RuntimeError("PyMuPDF (fitz) is not installed")

    settings = get_settings()
    doc = fitz.open(path)
    page_count = doc.page_count
    project_name = _project_name(doc, fallback_name)
    document = Document(project_name=project_name, page_count=page_count)

    n = min(page_count, settings.max_pages)
    if page_count > settings.max_pages:
        document.warnings.append(
            f"PDF has {page_count} pages; only first {settings.max_pages} processed."
        )

    zoom = settings.render_dpi / 72.0
    matrix = fitz.Matrix(zoom, zoom)
    seen_hashes: dict[str, int] = {}
    seen_phash: list[tuple[str, int]] = []

    for i in range(n):
        fpage = doc[i]
        pix = fpage.get_pixmap(matrix=matrix, alpha=False)
        image = np.frombuffer(pix.samples, dtype=np.uint8).reshape(
            pix.height, pix.width, pix.n
        )
        if pix.n == 4:
            image = image[:, :, :3]
        image = np.ascontiguousarray(image)

        page = Page(
            index=i,
            number=i + 1,
            width=fpage.rect.width,
            height=fpage.rect.height,
            image=image,
            scale=zoom,
            text=fpage.get_text("text") or "",
        )
        page.sha = page_hash(image)
        page.phash = perceptual_hash(image)
        page.blank = is_blank(image)

        if page.blank:
            document.warnings.append(f"Page {page.number} appears blank — skipped.")
        else:
            if page.sha in seen_hashes:
                page.duplicate_of = seen_hashes[page.sha]
            else:
                for ph, idx in seen_phash:
                    if hamming(ph, page.phash) <= 6:
                        page.duplicate_of = idx
                        break
                if page.duplicate_of is None:
                    seen_hashes[page.sha] = i
                    seen_phash.append((page.phash, i))

        # Vector primitives for the vector matcher (only for pages we keep)
        if not page.blank and page.duplicate_of is None:
            try:
                page.drawings = fpage.get_drawings()
            except Exception:
                page.drawings = []
            try:
                # (x0, y0, x1, y1, "word", block, line, word_no)
                page.words = [
                    (w[0], w[1], w[2], w[3], w[4]) for w in fpage.get_text("words")
                ]
            except Exception:
                page.words = []

            # Sheet classification (title band + rule-based type). Only used to
            # decide whether template matching runs on this page.
            page.title_text = _title_band(fpage)
            from app.services.page_classifier import classify_page
            page.page_type = classify_page(page).value

            # NOTE: OCR is intentionally NOT run automatically during ingestion.
            # Recognising raster sheets synchronously on upload is prohibitively
            # slow (and could hang the request), so ``_apply_ocr`` and the
            # ``ocr_engine`` remain available for explicit/opt-in use but are no
            # longer invoked here. Raster pages simply keep their (empty)
            # embedded text, matching the previous fast ingestion behaviour.

        document.pages.append(page)

    doc.close()
    return document
