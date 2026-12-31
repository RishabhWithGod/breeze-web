"""Optional OCR for scanned pages with little or no embedded text.

Uses PyMuPDF's Tesseract bridge when available. If Tesseract is not installed,
callers keep the embedded text and continue without failing the job.
"""

from __future__ import annotations

import logging
from typing import Any

logger = logging.getLogger(__name__)


def page_has_sparse_text(text: str, *, min_chars: int = 40) -> bool:
    return len((text or "").strip()) < min_chars


def extract_page_text_and_words(
    page: Any,
    *,
    enabled: bool = True,
    min_chars: int = 40,
    dpi: int = 150,
) -> tuple[str, list[tuple], bool]:
    """Return (text, words, used_ocr).

    ``words`` entries match PyMuPDF ``get_text("words")`` tuples when possible.
    """
    text = page.get_text("text") or ""
    words = list(page.get_text("words") or [])
    if not enabled or not page_has_sparse_text(text, min_chars=min_chars):
        return text, words, False
    try:
        textpage = page.get_textpage_ocr(dpi=dpi, full=True)
    except Exception as exc:
        logger.info("OCR unavailable for page (%s): %s", type(exc).__name__, exc)
        return text, words, False
    try:
        ocr_text = page.get_text("text", textpage=textpage) or ""
        ocr_words = list(page.get_text("words", textpage=textpage) or [])
    except Exception as exc:
        logger.info("OCR text extraction failed (%s): %s", type(exc).__name__, exc)
        return text, words, False
    if len(ocr_text.strip()) <= len(text.strip()):
        return text, words, False
    return ocr_text, ocr_words or words, True
