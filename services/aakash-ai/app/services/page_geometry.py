"""Deterministic coordinate transforms between PDF, display, normalized and image space.

Spaces
------
- **PDF space**: unrotated page coordinates. ``page.get_text("words")``,
  ``page.get_drawings()``, ``add_*_annot`` and ``page.insert_text`` use this
  space. ``page.draw_*`` shapes use a variant of it; see ``display_to_draw_matrix``.
- **Display space**: the page as a reader shows it, after ``/Rotate``. Its size is
  ``page.rect`` and ``page.get_pixmap()`` renders exactly this space.
- **Normalized space**: display space divided by ``page.rect`` width/height.
  Origin top-left, x to the right, y down, both in ``[0, 1]``. This is the
  ``normalized_page`` contract used in the extraction JSON and by the vision model,
  which only ever sees rendered (display-space) images.
- **Image space**: pixels of a full-page render or of a crop of one. A crop is
  described by its display-space origin and the render scale.

Never mix spaces: words must go through ``pdf_rect_to_display`` before they are
normalized, and normalized boxes must go through ``display_rect_to_pdf`` before
they are drawn.
"""

from __future__ import annotations

from dataclasses import dataclass

import fitz

from app.schemas.extraction import BoundingBox


def display_size(page: fitz.Page) -> tuple[float, float]:
    rect = page.rect
    return float(rect.width), float(rect.height)


def pdf_rect_to_display(page: fitz.Page, rect: fitz.Rect | tuple[float, float, float, float]) -> fitz.Rect:
    mapped = fitz.Rect(rect) * page.rotation_matrix
    mapped.normalize()
    return mapped


def display_rect_to_pdf(page: fitz.Page, rect: fitz.Rect | tuple[float, float, float, float]) -> fitz.Rect:
    """Display rect to the space ``get_text`` words and ``add_*_annot`` rects use."""
    mapped = fitz.Rect(rect) * page.derotation_matrix
    mapped.normalize()
    return mapped


def display_point_to_pdf(page: fitz.Page, point: fitz.Point | tuple[float, float]) -> fitz.Point:
    return fitz.Point(point) * page.derotation_matrix


def display_to_draw_matrix(page: fitz.Page) -> fitz.Matrix:
    """Matrix from display space to ``page.draw_*`` shape coordinates.

    PyMuPDF's ``Shape`` writes content through ``page.transformation_matrix``,
    which drops the CropBox origin on rotated pages, so ``derotation_matrix`` is
    off by the CropBox offset there. MuPDF's real page transform is exact.
    """
    if page.rotation % 360 == 0:
        return fitz.Matrix(page.derotation_matrix)
    ctm = _mupdf_page_ctm(page)
    if ctm is None:
        return fitz.Matrix(page.derotation_matrix)
    return ~ctm * page.transformation_matrix


def display_rect_to_draw(page: fitz.Page, rect: fitz.Rect | tuple[float, float, float, float]) -> fitz.Rect:
    mapped = fitz.Rect(rect) * display_to_draw_matrix(page)
    mapped.normalize()
    return mapped


def display_point_to_draw(page: fitz.Page, point: fitz.Point | tuple[float, float]) -> fitz.Point:
    return fitz.Point(point) * display_to_draw_matrix(page)


def _mupdf_page_ctm(page: fitz.Page) -> fitz.Matrix | None:
    try:
        from pymupdf import mupdf

        pdf_page = page._pdf_page(required=False)
        if not pdf_page.m_internal:
            return None
        ctm = mupdf.FzMatrix()
        mupdf.pdf_page_transform(pdf_page, mupdf.FzRect(mupdf.FzRect.Fixed_UNIT), ctm)
        return fitz.Matrix(ctm.a, ctm.b, ctm.c, ctm.d, ctm.e, ctm.f)
    except Exception:
        return None


def display_rect_to_normalized(page: fitz.Page, rect: fitz.Rect) -> BoundingBox | None:
    width, height = display_size(page)
    if width <= 0 or height <= 0:
        return None
    clipped = fitz.Rect(rect) & fitz.Rect(0, 0, width, height)
    if clipped.is_empty:
        return None
    return BoundingBox(
        x=round(clipped.x0 / width, 4),
        y=round(clipped.y0 / height, 4),
        width=round(max(clipped.width / width, 0.0001), 4),
        height=round(max(clipped.height / height, 0.0001), 4),
        coordinate_system="normalized_page",
    )


def normalized_to_display_rect(page: fitz.Page, box: BoundingBox) -> fitz.Rect:
    width, height = display_size(page)
    return fitz.Rect(
        box.x * width,
        box.y * height,
        (box.x + box.width) * width,
        (box.y + box.height) * height,
    )


def normalized_point_to_display(page: fitz.Page, x: float, y: float) -> fitz.Point:
    width, height = display_size(page)
    return fitz.Point(x * width, y * height)


def pdf_rect_to_normalized(page: fitz.Page, rect: fitz.Rect | tuple[float, float, float, float]) -> BoundingBox | None:
    return display_rect_to_normalized(page, pdf_rect_to_display(page, rect))


def normalized_to_pdf_rect(page: fitz.Page, box: BoundingBox) -> fitz.Rect:
    return display_rect_to_pdf(page, normalized_to_display_rect(page, box))


def normalized_to_draw_rect(page: fitz.Page, box: BoundingBox) -> fitz.Rect:
    return display_rect_to_draw(page, normalized_to_display_rect(page, box))


def box_center(box: BoundingBox) -> tuple[float, float]:
    return (box.x + box.width / 2.0, box.y + box.height / 2.0)


def display_words(page: fitz.Page, words: list[tuple] | None = None) -> list[tuple[float, float, float, float, str]]:
    """``get_text("words")`` tuples converted to display space (x0, y0, x1, y1, text)."""
    source = page.get_text("words") if words is None else words
    converted: list[tuple[float, float, float, float, str]] = []
    rotated = page.rotation % 360 != 0
    for word in source or []:
        if len(word) < 5:
            continue
        rect = fitz.Rect(float(word[0]), float(word[1]), float(word[2]), float(word[3]))
        if rotated:
            rect = pdf_rect_to_display(page, rect)
        converted.append((rect.x0, rect.y0, rect.x1, rect.y1, str(word[4])))
    return converted


@dataclass(frozen=True)
class ImageFrame:
    """Where an image (full render or crop) sits in display space.

    ``origin_x``/``origin_y`` are the display-space points of the image's top-left
    pixel, and ``scale`` is pixels per display point (``dpi / 72`` for a render).
    """

    origin_x: float
    origin_y: float
    scale: float

    def pixel_to_display(self, x: float, y: float) -> fitz.Point:
        return fitz.Point(self.origin_x + x / self.scale, self.origin_y + y / self.scale)

    def pixel_rect_to_display(self, x0: float, y0: float, x1: float, y1: float) -> fitz.Rect:
        top_left = self.pixel_to_display(x0, y0)
        bottom_right = self.pixel_to_display(x1, y1)
        return fitz.Rect(top_left, bottom_right)


def full_page_frame(scale: float) -> ImageFrame:
    return ImageFrame(origin_x=0.0, origin_y=0.0, scale=scale)


def crop_frame(clip: fitz.Rect, scale: float) -> ImageFrame:
    """Frame for ``page.get_pixmap(clip=clip, matrix=Matrix(scale, scale))`` with a display-space clip."""
    return ImageFrame(origin_x=float(clip.x0), origin_y=float(clip.y0), scale=scale)


@dataclass(frozen=True)
class RegionFrame:
    """Maps pixels of a (possibly rotated) region render back to display space.

    ``render_region`` renders ``clip`` (display space) through ``matrix``
    (scale, then an extra clockwise rotation). The pixmap's top-left pixel is the
    top-left of ``clip * matrix``, so a pixel maps back through
    ``(pixel + offset) * ~matrix``.
    """

    matrix: fitz.Matrix
    offset_x: float
    offset_y: float
    width: int
    height: int

    def pixel_to_display(self, x: float, y: float) -> fitz.Point:
        return fitz.Point(x + self.offset_x, y + self.offset_y) * ~self.matrix

    def image_normalized_to_display(self, nx: float, ny: float) -> fitz.Point:
        return self.pixel_to_display(nx * self.width, ny * self.height)

    def image_normalized_rect_to_display(self, nx: float, ny: float, nw: float, nh: float) -> fitz.Rect:
        corners = [
            self.image_normalized_to_display(nx, ny),
            self.image_normalized_to_display(nx + nw, ny),
            self.image_normalized_to_display(nx, ny + nh),
            self.image_normalized_to_display(nx + nw, ny + nh),
        ]
        return fitz.Rect(
            min(p.x for p in corners),
            min(p.y for p in corners),
            max(p.x for p in corners),
            max(p.y for p in corners),
        )


def render_region(
    page: fitz.Page,
    clip: fitz.Rect,
    *,
    max_edge_pixels: int,
    rotation: int = 0,
) -> tuple[fitz.Pixmap, RegionFrame]:
    """Render a display-space region, optionally turned clockwise so sideways drawings read upright."""
    rotation = int(rotation) % 360
    if rotation not in (0, 90, 180, 270):
        rotation = 0
    longest = max(clip.width, clip.height) or 1.0
    scale = max(0.5, float(max_edge_pixels) / longest)
    matrix = fitz.Matrix(scale, scale).prerotate(rotation)
    pixmap = page.get_pixmap(matrix=matrix, clip=clip, alpha=False)
    placed = clip * matrix
    frame = RegionFrame(
        matrix=matrix,
        offset_x=float(placed.x0),
        offset_y=float(placed.y0),
        width=pixmap.width,
        height=pixmap.height,
    )
    return pixmap, frame
