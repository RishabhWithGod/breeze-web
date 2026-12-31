"""Crop legend symbols from PDFs and keep durable image keys under private storage."""

from __future__ import annotations

import shutil
from pathlib import Path
from uuid import uuid4

import fitz
from fastapi import UploadFile

from app.core.file_storage import resolve_storage_path, storage_root
from app.schemas.extraction import LegendSymbol
from app.services.symbol_identity import fingerprint_image

ALLOWED_IMAGE_TYPES = {"image/png", "image/jpeg", "image/jpg", "image/webp", "application/octet-stream"}
_CROP_MATRIX = fitz.Matrix(3, 3)
_MAX_GLYPH_EDGE = 120  # points on the PDF page


def storage_key_for(path: Path | str | None) -> str | None:
    if not path:
        return None
    resolved = Path(path).resolve()
    root = storage_root()
    try:
        return str(resolved.relative_to(root))
    except ValueError:
        return str(resolved)


def absolute_image_path(storage_key: str | None) -> Path | None:
    if not storage_key:
        return None
    path = Path(storage_key)
    if path.is_absolute():
        return path if path.is_file() else None
    try:
        resolved = resolve_storage_path(storage_key)
    except ValueError:
        return None
    return resolved if resolved.is_file() else None


def crop_legend_symbol(pdf_path: Path, symbol: LegendSymbol, destination: Path) -> str | None:
    """Crop by model box first, then by the printed legend label to the left of the text."""
    destination.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    document = fitz.open(pdf_path)
    try:
        if symbol.page < 1 or symbol.page > document.page_count:
            return None
        page = document[symbol.page - 1]
        clip = _clip_from_box(page, symbol) or _clip_from_label(page, symbol)
        if clip is None or clip.is_empty or clip.width < 1 or clip.height < 1:
            return None
        page.get_pixmap(matrix=_CROP_MATRIX, clip=clip, alpha=False).save(destination)
    except Exception:
        return None
    finally:
        document.close()
    if not destination.is_file() or destination.stat().st_size == 0:
        destination.unlink(missing_ok=True)
        return None
    return storage_key_for(destination)


def detect_legend_glyph_clips(image_path: Path | str) -> list[tuple[float, fitz.Rect]]:
    """Find glyph crops by aligning to description-text rows on a rendered legend page.

    Returns (normalized_y_center, clip_rect) for each legend row that has ink in the
    left glyph column. Category headers without a glyph are skipped.
    """
    source = Path(image_path)
    if not source.is_file():
        return []
    document = fitz.open(source)
    try:
        page = document[0]
        rect = page.rect
        pix = page.get_pixmap(matrix=fitz.Matrix(1, 1), alpha=False)
        width, height = pix.width, pix.height
        samples = pix.samples
        step = max(3, pix.n)
        text_x0, text_x1 = int(0.18 * width), int(0.60 * width)
        row_ink = [0] * height
        for row in range(height):
            base = row * width
            for col in range(text_x0, text_x1):
                if samples[(base + col) * step] < 180:
                    row_ink[row] += 1
        raw_bands: list[tuple[int, int, int]] = []
        row = 0
        while row < height:
            if row_ink[row] > 20:
                start = row
                while row < height and row_ink[row] > 8:
                    row += 1
                if row - start >= 6:
                    raw_bands.append((start, row, sum(row_ink[start:row])))
            else:
                row += 1
        centers: list[float] = []
        for start, end, _score in raw_bands:
            cy = ((start + end) / 2) / height
            if centers and cy - centers[-1] < 0.038:
                continue
            if cy < 0.08:
                continue  # title / underline
            centers.append(cy)
        clips: list[tuple[float, fitz.Rect]] = []
        for cy in centers:
            clip = _glyph_clip_from_row_ink(page, cy)
            if clip is None:
                continue
            probe = page.get_pixmap(matrix=fitz.Matrix(1, 1), clip=clip, alpha=False)
            if _ink_ratio(probe) < 0.01:
                continue
            # Headers like LIGHTING/POWER/SWITCHES are wide text runs, not compact glyphs.
            if clip.width > 0.14 * rect.width and _ink_ratio(probe) > 0.12:
                continue
            ink_box = _ink_bounds(probe)
            if ink_box is not None:
                ink_w = ink_box[2] - ink_box[0] + 1
                ink_h = ink_box[3] - ink_box[1] + 1
                if ink_h > 0 and ink_w / ink_h > 2.6 and _ink_ratio(probe) > 0.05:
                    continue
            clips.append((cy, clip))
        return clips
    except Exception:
        return []
    finally:
        document.close()


def crop_legend_clip(image_path: Path | str, clip: fitz.Rect, destination: Path) -> str | None:
    source = Path(image_path)
    if not source.is_file():
        return None
    destination.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    document = fitz.open(source)
    try:
        page = document[0]
        bounded = clip & page.rect
        if bounded.is_empty or bounded.width < 2 or bounded.height < 2:
            return None
        page.get_pixmap(matrix=fitz.Matrix(1, 1), clip=bounded, alpha=False).save(destination)
    except Exception:
        return None
    finally:
        document.close()
    if not destination.is_file() or destination.stat().st_size == 0:
        destination.unlink(missing_ok=True)
        return None
    return storage_key_for(destination)


def crop_legend_from_image(image_path: Path | str, symbol: LegendSymbol, destination: Path) -> str | None:
    """Crop a glyph from a rendered legend page using a normalized bounding box.

    Vision models often place the box in the left margin on screenshot legends.
    If the model crop is nearly blank, snap to ink in the glyph column near the
    reported row Y so the stored PNG is the actual symbol.
    """
    box = symbol.bounding_box
    if box is None:
        return None
    source = Path(image_path)
    if not source.is_file():
        return None
    destination.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    document = fitz.open(source)
    try:
        page = document[0]
        rect = page.rect
        # Always snap to the left glyph column using the model's row Y. Model X/width
        # boxes on screenshot legends frequently cover description text instead.
        snapped = _glyph_clip_from_row_ink(page, box.y + (box.height * 0.5))
        clip = snapped or _padded_box_clip(rect, box)
        pix = page.get_pixmap(matrix=fitz.Matrix(1, 1), clip=clip, alpha=False) if clip is not None else None
        if pix is not None and _ink_ratio(pix) < 0.004 and snapped is not None:
            # Row Y may sit on a blank gap; nudge upward then downward one row pitch.
            for delta in (-0.03, 0.03, -0.05, 0.05):
                alt = _glyph_clip_from_row_ink(page, box.y + (box.height * 0.5) + delta)
                if alt is None:
                    continue
                alt_pix = page.get_pixmap(matrix=fitz.Matrix(1, 1), clip=alt, alpha=False)
                if _ink_ratio(alt_pix) >= 0.004:
                    clip, pix = alt, alt_pix
                    break
        if pix is None or clip is None or clip.is_empty:
            return None
        pix.save(destination)
    except Exception:
        return None
    finally:
        document.close()
    if not destination.is_file() or destination.stat().st_size == 0:
        destination.unlink(missing_ok=True)
        return None
    return storage_key_for(destination)


def _padded_box_clip(rect: fitz.Rect, box) -> fitz.Rect | None:
    pad_x = max(2.0, box.width * rect.width * 0.12)
    pad_y = max(2.0, box.height * rect.height * 0.12)
    clip = fitz.Rect(
        box.x * rect.width - pad_x,
        box.y * rect.height - pad_y,
        (box.x + box.width) * rect.width + pad_x,
        (box.y + box.height) * rect.height + pad_y,
    ) & rect
    if clip.is_empty or clip.width < 2 or clip.height < 2:
        return None
    return clip


def _ink_ratio(pix: fitz.Pixmap, threshold: int = 200) -> float:
    samples = pix.samples
    if not samples:
        return 0.0
    step = max(3, pix.n)
    total = len(samples) // step
    if total == 0:
        return 0.0
    dark = 0
    for index in range(0, len(samples), step):
        if samples[index] < threshold:
            dark += 1
    return dark / total


def _ink_bounds(pix: fitz.Pixmap, threshold: int = 180) -> tuple[int, int, int, int] | None:
    samples = pix.samples
    if not samples:
        return None
    step = max(3, pix.n)
    width, height = pix.width, pix.height
    min_x, min_y, max_x, max_y = width, height, -1, -1
    for row in range(height):
        base = row * width
        for col in range(width):
            if samples[(base + col) * step] < threshold:
                if col < min_x:
                    min_x = col
                if col > max_x:
                    max_x = col
                if row < min_y:
                    min_y = row
                if row > max_y:
                    max_y = row
    if max_x < min_x or max_y < min_y:
        return None
    return min_x, min_y, max_x, max_y


def _glyph_clip_from_row_ink(page: fitz.Page, y_center: float) -> fitz.Rect | None:
    """Crop the glyph column only (left of the description text).

    Screenshot legends put symbols near x≈0.05–0.17 and descriptions to the right.
    Searching further right latches onto description text, so the search window is
    fixed to the glyph column and tightened around dark ink near the row Y.
    """
    rect = page.rect
    y = max(0.0, min(1.0, y_center))
    band_half = 0.022
    top = max(0.0, (y - band_half) * rect.height)
    bottom = min(rect.height, (y + band_half) * rect.height)
    left = 0.035 * rect.width
    right = 0.175 * rect.width
    search = fitz.Rect(left, top, right, bottom) & rect
    if search.is_empty or search.height < 2:
        return None
    pix = page.get_pixmap(matrix=fitz.Matrix(1, 1), clip=search, alpha=False)
    step = max(3, pix.n)
    width, height = pix.width, pix.height
    samples = pix.samples
    min_x, min_y, max_x, max_y = width, height, -1, -1
    for row in range(height):
        base = row * width
        for col in range(width):
            if samples[(base + col) * step] < 180:
                if col < min_x:
                    min_x = col
                if col > max_x:
                    max_x = col
                if row < min_y:
                    min_y = row
                if row > max_y:
                    max_y = row
    if max_x < min_x or max_y < min_y:
        return search
    pad = 6.0
    clip = fitz.Rect(
        search.x0 + min_x - pad,
        search.y0 + min_y - pad,
        search.x0 + max_x + 1 + pad,
        search.y0 + max_y + 1 + pad,
    ) & rect
    # Keep annotations like GFI / R / S3 that sit just right of the glyph.
    if clip.width < 18:
        mid = (clip.x0 + clip.x1) / 2
        clip = fitz.Rect(mid - 16, clip.y0, mid + 22, clip.y1) & search
    if clip.height < 12:
        mid = (clip.y0 + clip.y1) / 2
        clip = fitz.Rect(clip.x0, mid - 14, clip.x1, mid + 14) & rect
    return clip if not clip.is_empty else search


def save_symbol_upload(upload: UploadFile, *, prefix: str = "symbols/manual") -> tuple[str, str | None, str | None]:
    """Persist an admin-uploaded glyph. Returns storage key, image hash, perceptual hash."""
    filename = Path(upload.filename or "symbol.png").name
    extension = Path(filename).suffix.lower() or ".png"
    if extension not in {".png", ".jpg", ".jpeg", ".webp"}:
        raise ValueError("Symbol images must be PNG, JPEG, or WebP.")
    mime = (upload.content_type or "application/octet-stream").lower()
    if mime not in ALLOWED_IMAGE_TYPES:
        raise ValueError("Unsupported symbol image content type.")

    storage_key = f"{prefix}/{uuid4().hex}{extension}"
    destination = resolve_storage_path(storage_key)
    destination.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with destination.open("wb") as target:
        shutil.copyfileobj(upload.file, target)
    if destination.stat().st_size == 0:
        destination.unlink(missing_ok=True)
        raise ValueError("Empty symbol images are not allowed.")
    fingerprints = fingerprint_image(destination)
    image_hash = fingerprints[0] if fingerprints else None
    perceptual_hash = fingerprints[1] if fingerprints else None
    return storage_key, image_hash, perceptual_hash


def copy_image_into_storage(source: Path, *, prefix: str = "symbols/manual") -> str:
    storage_key = f"{prefix}/{uuid4().hex}{source.suffix.lower() or '.png'}"
    destination = resolve_storage_path(storage_key)
    destination.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    shutil.copy2(source, destination)
    return storage_key


def _clip_from_box(page: fitz.Page, symbol: LegendSymbol) -> fitz.Rect | None:
    box = symbol.bounding_box
    if box is None:
        return None
    rect = page.rect
    clip = fitz.Rect(
        box.x * rect.width,
        box.y * rect.height,
        (box.x + box.width) * rect.width,
        (box.y + box.height) * rect.height,
    )
    return clip & rect


def _clip_from_label(page: fitz.Page, symbol: LegendSymbol) -> fitz.Rect | None:
    """Legend glyphs usually sit immediately left of the printed code or description."""
    probes = [value for value in (symbol.symbol, symbol.description, symbol.component_type) if value]
    for probe in probes:
        boxes = page.search_for(probe, quads=False)
        if not boxes and " " in probe:
            boxes = page.search_for(probe.split()[0], quads=False)
        if not boxes:
            continue
        text_box = boxes[0]
        height = max(text_box.height, 8)
        width = min(_MAX_GLYPH_EDGE, max(height * 1.4, 16))
        left = max(page.rect.x0, text_box.x0 - width - 4)
        top = max(page.rect.y0, text_box.y0 - height * 0.25)
        bottom = min(page.rect.y1, text_box.y1 + height * 0.25)
        right = min(text_box.x0 - 2, left + width)
        if right <= left:
            continue
        return fitz.Rect(left, top, right, bottom)
    return None
