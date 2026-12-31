"""One opened PDF: page text and geometry via pdfplumber, page images via pdfium."""
from __future__ import annotations

import io
import itertools
from dataclasses import dataclass
from operator import itemgetter
from functools import cached_property

import numpy as np
import pdfplumber
import pypdfium2 as pdfium


def dedupe_chars(chars: list[dict], tolerance: float = 1, extra_attrs: tuple[str, ...] = ("fontname", "size")) -> list[dict]:
    """pdfplumber's dedupe_chars, without its slow last step. pdfplumber puts the kept letters back in
    order with chars.index, which scans the whole list for each letter: a sheet with 70,000 letters
    took over 20 minutes. Here each letter's place is looked up instead; the letters kept are the same."""
    from pdfplumber.utils.clustering import cluster_objects

    key = itemgetter("upright", "text", *extra_attrs)
    pos_key = itemgetter("doctop", "x0")
    kept = []
    for _, grp in itertools.groupby(sorted(chars, key=key), key=key):
        for y_cluster in cluster_objects(list(grp), itemgetter("doctop"), tolerance):
            for x_cluster in cluster_objects(y_cluster, itemgetter("x0"), tolerance):
                kept.append(min(x_cluster, key=pos_key))
    order = {id(c): i for i, c in enumerate(chars)}
    return sorted(kept, key=lambda c: order[id(c)])


# labels written beside devices, used to settle the reading order of a turned label
SIDEWAYS_LABELS = {"GFI", "GFCI", "GFI/", "WP", "EM", "IG", "USB", "WR", "TR", "S/C", "SD", "CO"}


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
        # Where the page's top-left corner sits in pdfplumber's coordinates. Usually (0, 0), but a sheet
        # whose page box doesn't start at the origin (CAD exports with a centred box, like
        # [-1512 -1080 1512 1080]) puts every word and line off by that much. Everything read from
        # pdfplumber is moved by it, so text and drawing line up with the rendered image.
        self._ox, self._oy = float(self._plumber.bbox[0]), float(self._plumber.bbox[1])
        self.ocr_used = False
        # True for a sheet that was only looked over (its title block), not read: a sheet of another trade
        # on a set that has electrical sheets. Nothing on it is counted, so its drawing is never parsed.
        self.skimmed = False

    def quick_words(self) -> list[Word]:
        """The text layer's words straight from pdfium, without parsing the drawing: a fraction of a second
        on a sheet where pdfplumber takes a minute. Enough to read the title block."""
        import ctypes

        import pypdfium2.raw as raw

        page = self.doc._pdfium[self.index]
        # the box that is rendered is not always anchored at (0, 0): measure from its corner
        left, bottom = page.get_cropbox()[:2]
        top = page.get_size()[1] + bottom
        tp = page.get_textpage()
        try:
            n = tp.count_chars()
            text = tp.get_text_range(0, n) if n else ""
            out: list[Word] = []
            cur: list[tuple] = []
            l, r, b, t = (ctypes.c_double() for _ in range(4))

            def flush() -> None:
                if cur:
                    out.append(Word("".join(c[0] for c in cur), min(c[1] for c in cur), min(c[2] for c in cur),
                                    max(c[3] for c in cur), max(c[4] for c in cur), max(c[5] for c in cur)))
                    cur.clear()
            for i, ch in enumerate(text[:n]):
                if ch.isspace():
                    flush()
                    continue
                raw.FPDFText_GetCharBox(tp, i, l, r, b, t)
                size = float(raw.FPDFText_GetFontSize(tp, i))
                if cur and (abs(l.value - left - cur[-1][3]) > 0.6 * max(size, 1) or abs((top - t.value) - cur[-1][2]) > 0.5 * max(size, 1)):
                    flush()
                cur.append((ch, l.value - left, top - t.value, r.value - left, top - b.value, size))
            flush()
            return out
        finally:
            tp.close()

    def looks_drawn_text(self, words: list[Word]) -> bool:
        """A busy drawing with almost no text layer: its lettering was probably exported as shapes (or it is
        a scan), so the title block has to be read by text recognition."""
        import pypdfium2.raw as raw

        objects = raw.FPDFPage_CountObjects(self.doc._pdfium[self.index])
        letters = sum(len(w.text) for w in words)
        return letters < 20 or (letters < 600 and objects > 5000)

    @cached_property
    def words(self) -> list[Word]:
        if self.source in ("no_text", "raster") and self.doc.ocr:
            from . import ocr

            self.ocr_used = ocr.available()
            # small sheets carry small lettering: read them sharper
            dpi = ocr.OCR_DPI if max(self.width, self.height) > 1500 else 2 * ocr.OCR_DPI
            return ocr.read_words(self.render_gray(dpi), dpi)
        out = []
        ox, oy = self._ox, self._oy
        # dedupe: CAD "bold" text is often each letter printed twice on top of itself (FF11 for F1)
        for w in self._deduped.extract_words(extra_attrs=["size"], keep_blank_chars=False):
            if w.get("upright", True):
                out.append(Word(w["text"], w["x0"] - ox, w["top"] - oy, w["x1"] - ox, w["bottom"] - oy, float(w["size"])))
        return out + self._sideways_labels()

    @cached_property
    def _deduped(self):
        """The page with doubled letters removed (shared by words and sideways labels)."""
        p = self._plumber
        out = p.filter(lambda _: True)
        out._objects = {kind: objs for kind, objs in p.objects.items()}
        out._objects["char"] = dedupe_chars(p.chars)
        return out

    def _sideways_labels(self) -> list[Word]:
        """Short sideways labels (a GFI, an S or a bank of S switches turned with the wall). Their letters
        often come as separate pieces of text, so they are joined here by column. Long sideways runs are
        plot stamps and notes up the margin, and are left out."""
        chars = [c for c in self._deduped.chars if not c.get("upright", True) and c["text"].strip()]
        cols: dict[tuple[int, bool], list[dict]] = {}
        for c in chars:
            up = (c.get("matrix") or (0, 1))[1] > 0  # reads bottom to top
            cols.setdefault((round((c["x0"] + c["x1"]) / 2), up), []).append(c)
        out: list[Word] = []
        for (_, up), cs in cols.items():
            cs.sort(key=lambda c: c["top"])
            runs: list[list[dict]] = []
            for c in cs:
                if runs and c["top"] - runs[-1][-1]["bottom"] <= 0.6 * c["size"]:
                    runs[-1].append(c)
                else:
                    runs.append([c])
            for run in runs:
                if len(run) > 4 and len({c["text"] for c in run}) > 1:  # (SSSSS: a bank of five switches)
                    continue
                text = "".join(c["text"] for c in (reversed(run) if up else run))
                if text not in SIDEWAYS_LABELS and text[::-1] in SIDEWAYS_LABELS:
                    text = text[::-1]  # glyph boxes of turned text are not always placed in reading order
                out.append(Word(text, min(c["x0"] for c in run) - self._ox, run[0]["top"] - self._oy,
                                max(c["x1"] for c in run) - self._ox, run[-1]["bottom"] - self._oy, float(max(c["size"] for c in run))))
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
        ox, oy = self._ox, self._oy
        if ox or oy:
            segs = [(a - ox, b - oy, c - ox, d - oy) for a, b, c, d in segs]
        return segs

    @cached_property
    def source(self) -> str:  # cached, so release() can drop the parsed objects it reads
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
        if chars == 0:
            return "no_text"  # vector drawing whose lettering was exported as shapes
        # text only in the title block, a busy drawing beside it: the drawing's own lettering
        # (tags, room numbers, scales) was exported as shapes, so read the sheet by OCR
        # (upright letters only: a plot stamp runs sideways up the margin). A busy sheet with only a
        # few titles in it (a few dozen letters among tens of thousands of lines) is the same case.
        inner = sum(1 for c in p.chars if c["x0"] - self._ox < 0.75 * self.width and c.get("upright", True))
        if (inner < 30 and geom > 5000) or (inner < 200 and geom > 250 * inner):
            return "no_text"
        return "vector"

    def render_gray(self, dpi: int) -> np.ndarray:
        key = (self.index, dpi)
        cache = self.doc._renders
        if key not in cache:
            page = self.doc._pdfium[self.index]
            bmp = page.render(scale=dpi / 72, draw_annots=True)
            arr = bmp.to_numpy()
            if arr.ndim == 3:
                # brightest channel: black linework stays dark, while coloured highlights and
                # markup dots (an estimator's counted marks) turn light and stop hiding symbols
                arr = arr[:, :, :3].max(axis=2)
            cache[key] = np.ascontiguousarray(arr)
            if len(cache) > 6:  # keep memory bounded on big sets
                cache.pop(next(iter(cache)))
        return cache[key]

    def render_png(self, dpi: int) -> bytes:
        import cv2

        ok, buf = cv2.imencode(".png", self.render_gray(dpi), [cv2.IMWRITE_PNG_COMPRESSION, 6])
        if not ok:
            raise RuntimeError("PNG encode failed")
        return buf.tobytes()

    def release(self) -> None:
        """Frees this page's parsed drawing objects and renders; big sets would not fit in memory
        otherwise. Words and lines are kept; anything else is parsed again if asked for."""
        _ = self.source, self.words
        self._plumber.flush_cache()
        for attr in ("segments", "_deduped"):
            self.__dict__.pop(attr, None)
        for key in [k for k in self.doc._renders if k[0] == self.index]:
            del self.doc._renders[key]

    def release_renders(self) -> None:
        for key in [k for k in self.doc._renders if k[0] == self.index]:
            del self.doc._renders[key]

    @property
    def readable(self) -> bool:
        """Has text we can read: a real text layer, or OCR'd lettering."""
        if self.skimmed:
            return False
        _ = self.words
        return self.source in ("vector", "mixed") or self.ocr_used

    @property
    def rotation(self) -> int:
        return int(self._plumber.rotation or 0)


MAX_PAGE_AREA_PT2 = (60 * 72) * (144 * 72)  # 60 x 144 in


class PdfDoc:
    def __init__(self, data: bytes, ocr: bool = True):
        self.ocr = ocr  # read lettering by OCR on sheets with no text layer
        self._pdfium = pdfium.PdfDocument(data)
        self._plumber = pdfplumber.open(io.BytesIO(data))
        self._renders: dict[tuple[int, int], np.ndarray] = {}
        self.pages = [PdfPage(self, i) for i in range(len(self._plumber.pages))]
        # a sheet bigger than a long roll plot would need gigabytes to render
        self.oversize = [p.number for p in self.pages if p.width * p.height > MAX_PAGE_AREA_PT2]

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
    tops: list[float] = []
    for w in sorted(words, key=lambda w: (round(w.top, 1), w.x0)):
        # measured from the row's average height, so words on one baseline stay together even when a
        # neighbouring row (a note beside a legend) sits just under half a line away
        best, gap = None, None
        for i, row in enumerate(rows):
            ref = row[0]
            d = abs(tops[i] - w.top)
            if d < 0.5 * max(ref.size, w.size, 1) and abs(ref.size - w.size) < 0.35 * max(ref.size, 1) and (gap is None or d < gap):
                best, gap = i, d
        if best is not None:
            rows[best].append(w)
            tops[best] += (w.top - tops[best]) / len(rows[best])
        else:
            rows.append([w])
            tops.append(w.top)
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
