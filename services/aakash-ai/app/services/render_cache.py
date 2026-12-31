"""Content-addressed PDF page render cache.

Identical PDF bytes + render settings reuse prior PNGs. This speeds reprocessing
without changing model inputs, so extraction accuracy is unchanged.
"""

from __future__ import annotations

import hashlib
import logging
import shutil
from pathlib import Path

from app.core.config import settings
from app.core.file_storage import storage_root

logger = logging.getLogger(__name__)


def pdf_content_hash(pdf_path: Path) -> str:
    digest = hashlib.sha256()
    with pdf_path.open("rb") as handle:
        while True:
            chunk = handle.read(1024 * 1024)
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest()


def render_cache_dir(content_hash: str, *, max_edge_pixels: int | None, render_dpi: int) -> Path:
    edge = max_edge_pixels if max_edge_pixels is not None else 0
    return storage_root() / "render_cache" / content_hash[:2] / content_hash / f"dpi{render_dpi}_edge{edge}"


def cached_page_path(cache_root: Path, page_number: int) -> Path:
    return cache_root / f"page-{page_number:04d}.png"


def load_cached_pages(
    cache_root: Path,
    page_numbers: set[int],
    destination_dir: Path,
) -> dict[int, str]:
    """Copy cached pages into the job output directory. Returns hits only."""
    if not settings.render_cache_enabled or not page_numbers:
        return {}
    destination_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    hits: dict[int, str] = {}
    for page_number in sorted(page_numbers):
        source = cached_page_path(cache_root, page_number)
        if not source.is_file() or source.stat().st_size == 0:
            continue
        target = destination_dir / f"page-{page_number:04d}.png"
        if not target.exists() or target.stat().st_size == 0:
            shutil.copy2(source, target)
        hits[page_number] = str(target)
    return hits


def store_cached_pages(cache_root: Path, rendered: dict[int, str]) -> None:
    if not settings.render_cache_enabled or not rendered:
        return
    try:
        cache_root.mkdir(parents=True, exist_ok=True, mode=0o700)
        for page_number, image_path in rendered.items():
            source = Path(image_path)
            if not source.is_file() or source.stat().st_size == 0:
                continue
            target = cached_page_path(cache_root, page_number)
            if target.exists() and target.stat().st_size > 0:
                continue
            temporary = target.with_suffix(".png.tmp")
            shutil.copy2(source, temporary)
            temporary.replace(target)
    except OSError:
        logger.warning("render cache write failed", exc_info=False)
