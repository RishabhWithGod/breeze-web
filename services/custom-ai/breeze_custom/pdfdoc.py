"""One opened PDF: page text and geometry via pdfplumber, page images via pdfium."""
from __future__ import annotations

import io
from dataclasses import dataclass
from functools import cached_property

import numpy as np
import pdfplumber
import pypdfium2 as pdfium


@dataclass
class Word:
    text: str
    x0: float
    top: float
    x1: float
    bottom: float
    size: float

    @property
    def bbox(self) -> tuple[float, float, float, float]:
        return (self.x0, self.top, self.x1, self.bottom)


@dataclass
class TextLine:
    text: str
    x0: float
    top: float
    x1: float
    bottom: float
    size: float
    words: list[Word]

    @property
    def bbox(self) -> tuple[float, float, float, float]:
        return (self.x0, self.top, self.x1, self.bottom)


class PdfPage:
    def __init__(self, doc: "PdfDoc", index: int):
        self.doc = doc
        self.index = index
        self.number = index + 1
        self._plumber = doc._plumber.pages[index]
        self.width = float(self._plumber.width)
        self.height = float(self._plumber.height)

    @cached_property
    def words(self) -> list[Word]:
        out = []
        # Bold lettering is often drawn twice at the same spot ("FF11" for F1): drop the repeated characters.
        try:
            src = self._plumber.dedupe_chars(tolerance=1)
        except Exception:  # noqa: BLE001 - older pdfplumber
            src = self._plumber
        for w in src.extract_words(extra_attrs=["size"], keep_blank_chars=False):
            if w.get("upright", True):
                out.append(Word(w["text"], w["x0"], w["top"], w["x1"], w["bottom"], float(w["size"])))
        return out + self._shx_words(out)

    def _shx_words(self, real: list[Word]) -> list[Word]:
        """AutoCAD draws SHX-font lettering as line strokes, so the PDF has no text there. It usually also saves
        each piece of text as an invisible "AutoCAD SHX Text" comment with its box, which is a free, exact text
        layer. Horizontal ones are split into words, placing each word in proportion to its characters."""
        out: list[Word] = []
        try:
            annots = self._plumber.annots
        except Exception:
            return out
        for a in annots:
            if a.get("title") != "AutoCAD SHX Text" or not a.get("contents"):
                continue
            x0, x1, top, bottom = float(a["x0"]), float(a["x1"]), float(a["top"]), float(a["bottom"])
            text = a["contents"]
            h = bottom - top
            if h <= 0 or (len(text.strip()) > 1 and x1 - x0 < h):
                continue  # vertical or rotated text
            body = text.strip()  # padding spaces aren't inside the box
            if not body:
                continue
            for w in split_line(body, x0, top, x1, bottom, h):
                if not any(r.x0 < w.x1 and r.x1 > w.x0 and r.top < w.bottom and r.bottom > w.top for r in real):
                    out.append(w)
        return out

    @cached_property
    def lines(self) -> list[TextLine]:
        return group_lines(self.words)

    @cached_property
    def segments(self) -> list[tuple[float, float, float, float]]:
        """Straight drawn segments (x0, y0, x1, y1), top-left origin. Curves become polylines."""
        p = self._plumber
        segs: list[tuple[float, float, float, float]] = []
        for ln in p.lines:
            pts = ln.get("pts") or [(ln["x0"], ln["top"]), (ln["x1"], ln["bottom"])]
            segs += [(a[0], a[1], b[0], b[1]) for a, b in zip(pts, pts[1:])]
        for c in p.curves:
            pts = c.get("pts") or []
            segs += [(a[0], a[1], b[0], b[1]) for a, b in zip(pts, pts[1:])]
        for r in p.rects:
            x0, y0, x1, y1 = r["x0"], r["top"], r["x1"], r["bottom"]
            segs += [(x0, y0, x1, y0), (x1, y0, x1, y1), (x1, y1, x0, y1), (x0, y1, x0, y0)]
        return segs

    @cached_property
    def source(self) -> str:
        p = self._plumber
        chars = len(p.chars)
        geom = len(p.lines) + len(p.curves) + len(p.rects)
        area = self.width * self.height
        img_area = sum(max(0.0, (i["x1"] - i["x0"]) * (i["bottom"] - i["top"])) for i in p.images)
        big_image = img_area > 0.4 * area
        if big_image and chars < 20 and geom < 50:
            return "raster"
        if big_image:
            return "mixed"
        return "vector"

    def render_gray(self, dpi: int) -> np.ndarray:
        key = (self.index, dpi)
        cache = self.doc._renders
        if key not in cache:
            page = self.doc._pdfium[self.index]
            # Comments (pen markups, clouds, highlights) are left out, and colored ink is washed out: the drawing
            # is black, while highlighter dots and red-pen notes added by whoever marked the set up are colored.
            rgb = page.render(scale=dpi / 72, draw_annots=False).to_numpy()[:, :, :3]
            hi = rgb.max(axis=2)
            lo = rgb.min(axis=2)
            lum = (0.299 * rgb[:, :, 0] + 0.587 * rgb[:, :, 1] + 0.114 * rgb[:, :, 2]).astype(np.uint8)
            cache[key] = np.ascontiguousarray(np.where(hi.astype(np.int16) - lo > 60, hi, lum))
            if len(cache) > 6:  # keep memory bounded on big sets
                cache.pop(next(iter(cache)))
        return cache[key]

    def render_png(self, dpi: int) -> bytes:
        import cv2

        ok, buf = cv2.imencode(".png", self.render_gray(dpi), [cv2.IMWRITE_PNG_COMPRESSION, 6])
        if not ok:
            raise RuntimeError("PNG encode failed")
        return buf.tobytes()

    @property
    def rotation(self) -> int:
        return int(self._plumber.rotation or 0)


def split_line(text: str, x0: float, top: float, x1: float, bottom: float, size: float) -> list[Word]:
    """Words from one line of text whose box is known but not each word's: each word is placed in proportion to
    its characters."""
    body = text.strip()
    if not body:
        return []
    step = (x1 - x0) / len(body)
    out, i = [], 0
    for part in body.split(" "):
        if part:
            wx0 = x0 + i * step
            out.append(Word(part, wx0, top, wx0 + len(part) * step, bottom, size))
        i += len(part) + 1
    return out


class PdfDoc:
    def __init__(self, data: bytes):
        self._pdfium = pdfium.PdfDocument(data)
        self._plumber = pdfplumber.open(io.BytesIO(data))
        self._renders: dict[tuple[int, int], np.ndarray] = {}
        self.pages = [PdfPage(self, i) for i in range(len(self._plumber.pages))]

    def close(self) -> None:
        self._plumber.close()
        self._pdfium.close()

    def __enter__(self) -> "PdfDoc":
        return self

    def __exit__(self, *exc) -> None:
        self.close()


def group_lines(words: list[Word]) -> list[TextLine]:
    """Groups words into text lines, splitting a row where the gap is wider than about two characters."""
    rows: list[list[Word]] = []
    for w in sorted(words, key=lambda w: (round(w.top, 1), w.x0)):
        # Join the row whose top is closest. A loose limit (half a letter) let a stray mark just above a line take
        # that line's words one by one, splitting the line into single words.
        best, best_d = None, float("inf")
        for row in rows:
            ref = row[0]
            d = abs(ref.top - w.top)
            if d < 0.4 * max(ref.size, w.size, 1) and abs(ref.size - w.size) < 0.35 * max(ref.size, 1) and d < best_d:
                best, best_d = row, d
        if best is not None:
            best.append(w)
        else:
            rows.append([w])
    out: list[TextLine] = []
    for row in rows:
        row.sort(key=lambda w: w.x0)
        seg = [row[0]]
        for w in row[1:]:
            if w.x0 - seg[-1].x1 > 1.6 * max(w.size, seg[-1].size):
                out.append(_line(seg))
                seg = [w]
            else:
                seg.append(w)
        out.append(_line(seg))
    out.sort(key=lambda l: (l.top, l.x0))
    return out


def _line(ws: list[Word]) -> TextLine:
    return TextLine(
        text=" ".join(w.text for w in ws),
        x0=min(w.x0 for w in ws), top=min(w.top for w in ws),
        x1=max(w.x1 for w in ws), bottom=max(w.bottom for w in ws),
        size=max(w.size for w in ws), words=ws,
    )
