from __future__ import annotations

import hashlib
import json
import os
import re
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

import fitz  # PyMuPDF

DEFAULT_MAX_PDF_BYTES = 1024 * 1024 * 1024
DEFAULT_MAX_PAGES = 2000
DEFAULT_RENDER_DPI = 150


@dataclass
class PageResult:
    page_number: int
    width_points: float
    height_points: float
    rotation: int
    text: str
    text_char_count: int
    rendered_image: str | None


@dataclass
class DrawingResult:
    source_filename: str
    source_sha256: str
    page_count: int
    is_searchable: bool
    total_text_characters: int
    pages: list[PageResult]
    warnings: list[str]

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def _safe_filename(filename: str) -> str:
    name = Path(filename).name
    name = re.sub(r"[^A-Za-z0-9._-]+", "_", name).strip("._")
    return name or "drawing.pdf"


def _size_limit(max_pdf_bytes: int | None) -> int:
    if max_pdf_bytes is not None:
        return max_pdf_bytes
    from app.core.config import settings

    return settings.max_upload_bytes


def _page_limit(max_pages: int | None) -> int:
    if max_pages is not None:
        return max_pages
    from app.core.config import settings

    return settings.max_pdf_pages


def inspect_pdf(
    pdf_path: str | Path,
    *,
    max_pdf_bytes: int | None = None,
    max_pages: int | None = None,
) -> int:
    """Validate a PDF and return its page count without rendering pages."""
    source = Path(pdf_path).resolve()
    max_pdf_bytes = _size_limit(max_pdf_bytes)
    max_pages = _page_limit(max_pages)
    if not source.is_file():
        raise FileNotFoundError(f"PDF not found: {source}")
    if source.suffix.lower() != ".pdf":
        raise ValueError("Only PDF drawings are supported.")
    size = source.stat().st_size
    if size <= 0:
        raise ValueError("The uploaded PDF is empty.")
    if size > max_pdf_bytes:
        limit_mb = max_pdf_bytes // (1024 * 1024)
        raise ValueError(f"PDF exceeds the configured limit of {limit_mb} MB.")

    try:
        document = fitz.open(source)
    except Exception as exc:
        raise ValueError("The file could not be opened as a valid PDF.") from exc

    with document:
        if document.is_encrypted:
            raise ValueError("Encrypted PDFs are not supported.")
        if document.page_count == 0:
            raise ValueError("The PDF contains no pages.")
        if document.page_count > max_pages:
            raise ValueError(f"PDF exceeds the {max_pages}-page safety limit.")
        return int(document.page_count)


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(8 * 1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def process_pdf(
    pdf_path: str | Path,
    output_dir: str | Path,
    *,
    render_dpi: int = DEFAULT_RENDER_DPI,
    max_pdf_bytes: int | None = None,
    max_pages: int | None = None,
    render_page_numbers: set[int] | None = None,
) -> DrawingResult:
    """Extract embedded PDF text and render pages for later OCR/AI steps.

    render_page_numbers limits rasterization. None renders every page. An empty
    set extracts text only, which is how large drawing sets avoid writing an
    image for every sheet. This does not modify the source PDF or call an AI
    provider. Store output_dir outside the public web root.
    """
    source = Path(pdf_path).resolve()
    target = Path(output_dir).resolve()
    max_pdf_bytes = _size_limit(max_pdf_bytes)
    max_pages = _page_limit(max_pages)

    if not source.is_file():
        raise FileNotFoundError(f"PDF not found: {source}")
    if source.suffix.lower() != ".pdf":
        raise ValueError("Only PDF drawings are supported by this first pipeline.")
    size = source.stat().st_size
    if size <= 0:
        raise ValueError("The uploaded PDF is empty.")
    if size > max_pdf_bytes:
        limit_mb = max_pdf_bytes // (1024 * 1024)
        raise ValueError(f"PDF exceeds the configured limit of {limit_mb} MB.")
    if render_dpi < 72 or render_dpi > 300:
        raise ValueError("render_dpi must be between 72 and 300.")

    target.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(target, 0o700)
    warnings: list[str] = []
    pages: list[PageResult] = []
    total_chars = 0
    source_hash = sha256_file(source)

    try:
        document = fitz.open(source)
    except Exception as exc:
        raise ValueError("The file could not be opened as a valid PDF.") from exc

    with document:
        if document.is_encrypted:
            raise ValueError("Encrypted PDFs are not supported by this worker yet.")
        if document.page_count == 0:
            raise ValueError("The PDF contains no pages.")
        if document.page_count > max_pages:
            raise ValueError(f"PDF exceeds the {max_pages}-page safety limit.")

        matrix = fitz.Matrix(render_dpi / 72, render_dpi / 72)
        for index, page in enumerate(document):
            page_no = index + 1
            text = (page.get_text("text") or "").replace("\x00", "").strip()
            total_chars += len(text)
            image_value: str | None = None
            if render_page_numbers is None or page_no in render_page_numbers:
                image_path = target / f"page-{page_no:04d}.png"
                pixmap = page.get_pixmap(matrix=matrix, alpha=False)
                pixmap.save(image_path)
                pixmap = None
                image_value = str(image_path)
            pages.append(PageResult(
                page_number=page_no,
                width_points=round(float(page.rect.width), 3),
                height_points=round(float(page.rect.height), 3),
                rotation=int(page.rotation),
                text=text,
                text_char_count=len(text),
                rendered_image=image_value,
            ))

        if total_chars == 0:
            warnings.append("No embedded text found. The drawing may be scanned and will need OCR.")
        elif total_chars < 50:
            warnings.append("Very little embedded text found. OCR may still be useful.")

    return DrawingResult(
        source_filename=_safe_filename(source.name),
        source_sha256=source_hash,
        page_count=len(pages),
        is_searchable=total_chars > 0,
        total_text_characters=total_chars,
        pages=pages,
        warnings=warnings,
    )


def render_pdf_pages(
    pdf_path: str | Path,
    output_dir: str | Path,
    page_numbers: set[int],
    *,
    render_dpi: int = DEFAULT_RENDER_DPI,
    max_edge_pixels: int | None = None,
    use_cache: bool = True,
) -> dict[int, str]:
    """Rasterize only the requested pages. One pixmap is released before the next page.

    When enabled, identical PDF bytes reuse prior renders so reprocessing is faster
    without changing the images sent to the model.
    """
    if not page_numbers:
        return {}
    if render_dpi < 72 or render_dpi > 300:
        raise ValueError("render_dpi must be between 72 and 300.")
    if max_edge_pixels is not None and max_edge_pixels < 512:
        raise ValueError("max_edge_pixels must be at least 512.")
    source = Path(pdf_path).resolve()
    target = Path(output_dir).resolve()
    target.mkdir(parents=True, exist_ok=True, mode=0o700)

    from app.core.config import settings
    from app.services.render_cache import (
        load_cached_pages,
        pdf_content_hash,
        render_cache_dir,
        store_cached_pages,
    )

    rendered: dict[int, str] = {}
    missing = set(page_numbers)
    cache_root: Path | None = None
    if use_cache and settings.render_cache_enabled:
        try:
            cache_root = render_cache_dir(
                pdf_content_hash(source),
                max_edge_pixels=max_edge_pixels,
                render_dpi=render_dpi,
            )
            hits = load_cached_pages(cache_root, page_numbers, target)
            rendered.update(hits)
            missing = {page for page in page_numbers if page not in hits}
        except OSError:
            cache_root = None
            missing = set(page_numbers)

    if not missing:
        return rendered

    try:
        document = fitz.open(source)
    except Exception as exc:
        raise ValueError("The file could not be opened as a valid PDF.") from exc
    freshly_rendered: dict[int, str] = {}
    with document:
        for page_number in sorted(missing):
            if page_number < 1 or page_number > document.page_count:
                continue
            page = document[page_number - 1]
            zoom = render_dpi / 72
            if max_edge_pixels:
                long_edge = max(page.rect.width, page.rect.height)
                if long_edge > 0:
                    zoom = min(zoom, max_edge_pixels / long_edge)
            image_path = target / f"page-{page_number:04d}.png"
            pixmap = page.get_pixmap(matrix=fitz.Matrix(zoom, zoom), alpha=False)
            pixmap.save(image_path)
            pixmap = None
            path_str = str(image_path)
            rendered[page_number] = path_str
            freshly_rendered[page_number] = path_str
    if cache_root is not None and freshly_rendered:
        store_cached_pages(cache_root, freshly_rendered)
    return rendered


def write_result(result: DrawingResult, output_path: str | Path) -> Path:
    destination = Path(output_path).resolve()
    destination.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    temp_path = destination.with_suffix(destination.suffix + ".tmp")
    temp_path.write_text(json.dumps(result.to_dict(), indent=2, ensure_ascii=False), encoding="utf-8")
    os.chmod(temp_path, 0o600)
    temp_path.replace(destination)
    return destination
