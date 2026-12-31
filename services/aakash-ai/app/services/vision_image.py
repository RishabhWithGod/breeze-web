"""Safe image payloads for OpenAI vision (MIME sniff + SVG→PNG conversion).

Historical RAG hints often point at SVG legend crops. Vision endpoints expect raster
formats; labeling SVG bytes as image/png causes ``unsupported image format`` failures.
"""

from __future__ import annotations

import base64
import logging
import tempfile
from pathlib import Path
from typing import Any

import fitz

logger = logging.getLogger(__name__)

# Vision-friendly raster MIME types (OpenAI image_url data URLs).
SUPPORTED_VISION_MIME = frozenset({"image/png", "image/jpeg", "image/gif", "image/webp"})
_MAX_EDGE_PX = 512


def sniff_image_mime(path: Path | str, *, data: bytes | None = None) -> str | None:
    """Detect MIME from magic bytes (extension is ignored)."""
    file_path = Path(path)
    payload = data
    if payload is None:
        if not file_path.is_file():
            return None
        try:
            payload = file_path.read_bytes()
        except OSError:
            return None
    if not payload:
        return None
    head = payload[:64].lstrip().lower()
    if payload.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if payload.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if payload.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    if len(payload) >= 12 and payload[:4] == b"RIFF" and payload[8:12] == b"WEBP":
        return "image/webp"
    if any(head.startswith(marker) for marker in (b"<?xml", b"<svg", b"<!doctype svg")):
        return "image/svg+xml"
    # UTF-8 BOM + svg / svg anywhere in the preamble
    sample = payload[:512].lower()
    if payload.startswith(b"\xef\xbb\xbf") and b"<svg" in sample:
        return "image/svg+xml"
    if b"<svg" in sample:
        return "image/svg+xml"
    return None


def rasterize_for_vision(
    path: Path | str,
    *,
    label: str | None = None,
    max_edge: int = _MAX_EDGE_PX,
) -> tuple[bytes, str] | None:
    """Return ``(png_or_jpeg_bytes, mime)`` suitable for OpenAI vision, or None to skip.

    SVG is rasterized via MuPDF. Corrupt/empty/missing files return None so callers
    can drop that single hint without failing the whole extraction.
    """
    file_path = Path(path)
    if not file_path.is_file():
        logger.warning("Vision image missing (%s): %s", label or "unknown", file_path.name)
        return None
    try:
        raw = file_path.read_bytes()
    except OSError as exc:
        logger.warning("Vision image unreadable (%s): %s", label or file_path.name, type(exc).__name__)
        return None
    if not raw:
        logger.warning("Vision image empty (%s): %s", label or "unknown", file_path.name)
        return None

    mime = sniff_image_mime(file_path, data=raw)
    if mime in SUPPORTED_VISION_MIME and mime != "image/svg+xml":
        # Already a supported raster; keep as-is (do not re-encode).
        return raw, mime

    if mime == "image/svg+xml" or mime is None:
        converted = _rasterize_with_mupdf(file_path, max_edge=max_edge)
        if converted is not None:
            if mime == "image/svg+xml":
                logger.info(
                    "Rasterized SVG historical hint for vision (%s → PNG, %s bytes)",
                    label or file_path.name,
                    len(converted),
                )
            return converted, "image/png"
        if mime == "image/svg+xml":
            logger.warning(
                "Skipping unusable SVG historical hint (%s); extraction continues without it.",
                label or file_path.name,
            )
            return None
        # Unknown bytes: attempt MuPDF open; if that fails, skip.
        logger.warning(
            "Skipping unrecognized/unusable vision image (%s).",
            label or file_path.name,
        )
        return None

    logger.warning("Skipping unsupported vision MIME %s (%s).", mime, label or file_path.name)
    return None


def vision_image_part(
    path: str | Path,
    *,
    detail: str = "high",
    label: str | None = None,
) -> dict[str, Any] | None:
    """Build an OpenAI ``image_url`` content part, or None when the image must be skipped."""
    prepared = rasterize_for_vision(path, label=label)
    if prepared is None:
        return None
    payload, mime = prepared
    if detail not in {"low", "high", "auto"}:
        detail = "high"
    encoded = base64.standard_b64encode(payload).decode("ascii")
    return {
        "type": "image_url",
        "image_url": {"url": f"data:{mime};base64,{encoded}", "detail": detail},
    }


def prefer_raster_path(
    *,
    symbol_image_path: str | None,
    normalized_symbol_data: dict[str, Any] | None = None,
) -> str | None:
    """Prefer PNG/JPEG storage keys over SVG for vision consumers."""
    media = normalized_symbol_data if isinstance(normalized_symbol_data, dict) else {}
    raster = media.get("raster_path")
    svg = media.get("svg_path")
    # Prefer explicit raster, then non-svg symbol_image_path, then svg last.
    for candidate in (raster, symbol_image_path, svg):
        if not candidate:
            continue
        text = str(candidate)
        if text.casefold().endswith(".svg"):
            continue
        return text
    return symbol_image_path or (str(svg) if svg else None)


def _rasterize_with_mupdf(path: Path, *, max_edge: int) -> bytes | None:
    document = None
    try:
        document = fitz.open(path)
        if document.page_count < 1:
            return None
        page = document[0]
        rect = page.rect
        if rect.width <= 0 or rect.height <= 0:
            return None
        scale = min(float(max_edge) / max(rect.width, rect.height), 4.0)
        scale = max(scale, 1.0)
        pix = page.get_pixmap(matrix=fitz.Matrix(scale, scale), alpha=False)
        # Write to a temp PNG then read bytes (stable across PyMuPDF versions).
        with tempfile.NamedTemporaryFile(suffix=".png", delete=False) as handle:
            tmp = Path(handle.name)
        try:
            pix.save(tmp.as_posix())
            data = tmp.read_bytes()
        finally:
            tmp.unlink(missing_ok=True)
        if not data or not data.startswith(b"\x89PNG"):
            return None
        return data
    except Exception as exc:
        logger.warning("MuPDF rasterize failed for %s (%s)", path.name, type(exc).__name__)
        return None
    finally:
        if document is not None:
            document.close()
