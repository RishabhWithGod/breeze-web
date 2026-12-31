"""Finds symbols on a sheet and checks every candidate before it is counted.

Stage 1 is template matching (match.find) of each legend symbol at four rotations. A good correlation score
alone lets through look-alikes, so stage 2 verifies each candidate:

- ink check: nearly all of the symbol's strokes must be present on the page at that spot (coverage), and the
  spot must not hold much ink the symbol doesn't have (extra);
- text check (vector pages): the text inside the spot must be exactly the symbol's own text. This is what tells
  a switch "S" from the S in "CLASSROOM", and an "OS" sensor from an "SD" smoke detector.

The two checks plus the score give each mark its confidence.
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Optional

import cv2
import numpy as np

from .match import INK, Hit, _overlap, find, prepare, strip_long_lines
from .pdfdoc import PdfPage, TextLine, Word

FINE_DPI = 200  # for checking small lettering on scanned sheets
TEXT_MIN = 0.85  # lettering must correlate at least this well at FINE_DPI
CIRCUIT = re.compile(r"^[A-Z]{1,4}\d{0,2}-?\d{0,2}-\d{1,3}[A-Z]?$")


@dataclass
class Template:
    id: str
    name: str
    kind: str
    category: str
    gray: np.ndarray  # prepared (blurred) crop at the matching DPI
    ink: np.ndarray  # bool mask of the symbol's strokes
    text: str  # letters drawn inside the symbol ("S", "GFI", "OS"), "" for pure graphics
    page: int
    bbox_pt: tuple[float, float, float, float]
    scale: float = 1.0
    bare_text: bool = False  # the symbol is only letters (a switch "S"), so on scans it can hide inside words
    text_fine: Optional[np.ndarray] = None  # the symbol's lettering at FINE_DPI, to read it on scans
    tag: str = ""  # letters written beside the drawing ("GFI", "3", "OS"): must be found next to each copy
    full: Optional["Template"] = None  # with a tag: the whole legend crop, letters included, for scanned sheets


@dataclass
class Mark:
    template: Template
    page: int
    bbox_pt: tuple[float, float, float, float]
    rotation: int
    score: float
    coverage: float
    extra: float
    confidence: float
    tags: dict[str, str] = field(default_factory=dict)


def norm_text(s: str) -> str:
    return re.sub(r"[^A-Z0-9]", "", s.upper())


def words_in(words: list[Word], box: tuple[float, float, float, float], pad: float = 1.0) -> list[Word]:
    x0, y0, x1, y1 = box
    out = []
    for w in words:
        cx, cy = (w.x0 + w.x1) / 2, (w.top + w.bottom) / 2
        if x0 - pad <= cx <= x1 + pad and y0 - pad <= cy <= y1 + pad:
            out.append(w)
    return out


def words_touching(words: list[Word], box: tuple[float, float, float, float]) -> list[Word]:
    x0, y0, x1, y1 = box
    return [w for w in words if w.x1 > x0 and w.x0 < x1 and w.bottom > y0 and w.top < y1]


def make_template(tid: str, name: str, kind: str, category: str, page: PdfPage, gray: np.ndarray, dpi: int,
                  bbox_pt: tuple[float, float, float, float], tight: bool = True, scale: float = 1.0) -> Optional[Template]:
    """Crops a symbol from a rendered page. With `tight`, the crop shrinks to the ink inside the box."""
    k = dpi / 72.0
    x0, y0, x1, y1 = (int(round(v * k)) for v in bbox_pt)
    x0, y0 = max(0, x0), max(0, y0)
    crop = gray[y0:y1, x0:x1]
    if crop.size == 0:
        return None
    if tight:
        ys, xs = np.nonzero(crop < INK)
        if xs.size < 8:
            return None
        bx0, by0, bx1, by1 = int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1
        x0, y0, x1, y1 = x0 + bx0, y0 + by0, x0 + bx1, y0 + by1
    pad = 2
    x0, y0 = max(0, x0 - pad), max(0, y0 - pad)
    x1, y1 = min(gray.shape[1], x1 + pad), min(gray.shape[0], y1 + pad)
    crop = gray[y0:y1, x0:x1]
    if scale != 1.0:
        crop = cv2.resize(crop, None, fx=scale, fy=scale, interpolation=cv2.INTER_AREA)
    tight_pt = (x0 / k, y0 / k, x1 / k, y1 / k)
    text = ""
    bare = False
    if page.source != "raster":
        # Characters of a symbol font (a "$" switch, "db" receptacle bars) are drawing, not lettering: the plans
        # often draw the same symbol as plain strokes.
        glyph = glyph_size(page.words)
        inside = words_in(page.words, tight_pt, pad=0.5)
        big = [w for w in inside if w.size >= glyph and len(w.text) <= 3]
        if any(_fonty(w.text) for w in big):
            inside = [w for w in inside if w not in big]
        tagged = _split_tag(tid, name, kind, category, page, crop, inside, tight_pt, k * scale, scale)
        if tagged is not None:
            tagged.full = make_template(tid, name, kind, category, _NoText(page), gray, dpi, bbox_pt, tight, scale)
            return tagged
        text = norm_text("".join(w.text for w in inside))
        if inside:
            ink = crop < INK
            m = np.zeros_like(ink)
            for w in inside:
                wx0, wy0 = int((w.x0 - tight_pt[0]) * k * scale) - 1, int((w.top - tight_pt[1]) * k * scale) - 1
                wx1, wy1 = int((w.x1 - tight_pt[0]) * k * scale) + 2, int((w.bottom - tight_pt[1]) * k * scale) + 2
                m[max(0, wy0):wy1, max(0, wx0):wx1] = True
            bare = (ink & ~m).sum() <= 0.05 * max(1, ink.sum())
            if scale == 1.0:
                tx0 = min(w.x0 for w in inside) - 0.5
                ty0 = min(w.top for w in inside) - 0.5
                tx1 = max(w.x1 for w in inside) + 0.5
                ty1 = max(w.bottom for w in inside) + 0.5
                kf = FINE_DPI / 72.0
                fine = page.render_gray(FINE_DPI)
                text_fine = fine[int(ty0 * kf):int(ty1 * kf) + 1, int(tx0 * kf):int(tx1 * kf) + 1]
                if text_fine.size and text_fine.std() > 8:
                    return Template(tid, name, kind, category, prepare(crop), crop < INK, text, page.number, tight_pt,
                                    scale, bare, prepare(text_fine))
    return Template(tid, name, kind, category, prepare(crop), crop < INK, text, page.number, tight_pt, scale, bare)


class _NoText:
    """A page seen as a scan (no text), to build the whole-crop template that scanned sheets are matched with."""
    source = "raster"

    def __init__(self, page: PdfPage):
        self.number = page.number


def _split_tag(tid: str, name: str, kind: str, category: str, page: PdfPage, crop: np.ndarray, inside: list[Word],
               box_pt: tuple[float, float, float, float], kk: float, scale: float) -> Optional[Template]:
    """A drawing with letters beside it (a receptacle with "GFI", a switch with a "3"): the plans write those
    letters in different places and sizes ("GFCI" under the symbol), so the drawing alone is matched and the
    letters are looked for next to it. Letters that make up most of the symbol (a boxed "D") stay part of it."""
    tagw = [w for w in inside if norm_text(w.text)]
    if not tagw:
        return None
    ink = crop < INK
    m = np.zeros_like(ink)
    for w in tagw:
        wx0, wy0 = int((w.x0 - box_pt[0]) * kk) - 1, int((w.top - box_pt[1]) * kk) - 1
        wx1, wy1 = int((w.x1 - box_pt[0]) * kk) + 2, int((w.bottom - box_pt[1]) * kk) + 2
        m[max(0, wy0):wy1, max(0, wx0):wx1] = True
    rest = ink & ~m
    if rest.sum() < max(12, 0.3 * ink.sum()):
        return None
    # The drawing must stand apart from the letters: a box drawn around them is a lettered symbol, not a tag.
    ys, xs = np.nonzero(rest)
    gx0, gy0, gx1, gy1 = xs.min(), ys.min(), xs.max() + 1, ys.max() + 1
    for w in tagw:
        cx, cy = ((w.x0 + w.x1) / 2 - box_pt[0]) * kk, ((w.top + w.bottom) / 2 - box_pt[1]) * kk
        if gx0 < cx < gx1 and gy0 < cy < gy1:
            return None
    pad = 2
    gx0, gy0 = max(0, gx0 - pad), max(0, gy0 - pad)
    gx1, gy1 = min(crop.shape[1], gx1 + pad), min(crop.shape[0], gy1 + pad)
    g = crop.copy()
    g[m] = 255
    g = g[gy0:gy1, gx0:gx1]
    bx = (box_pt[0] + gx0 / kk, box_pt[1] + gy0 / kk, box_pt[0] + gx1 / kk, box_pt[1] + gy1 / kk)
    tag = norm_text("".join(w.text for w in sorted(tagw, key=lambda w: (w.top, w.x0))))
    return Template(tid, name, kind, category, prepare(g), g < INK, "", page.number, bx, scale, False, None, tag)


def tag_matches(want: str, got: str) -> bool:
    if not want or not got:
        return False
    if want == got:
        return True
    if len(want) < 2 or len(got) < 2:
        return False
    short, long_ = sorted((want, got), key=len)
    it = iter(long_)
    if long_[0] == short[0] and all(c in it for c in short):  # GFI / GFCI: one is the other with letters left out
        return True
    return len(short) >= 3 and _edits(want, got) <= 1  # one letter misread or mistyped


def _edits(a: str, b: str) -> int:
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i]
        for j, cb in enumerate(b, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ca != cb)))
        prev = cur
    return prev[-1]


def _tag_near(words: list[Word], box: tuple[float, float, float, float], tag: str) -> bool:
    x0, y0, x1, y1 = box
    reach = 1.2 * max(x1 - x0, y1 - y0)
    for w in words:
        dx = max(0.0, w.x0 - x1, x0 - w.x1)
        dy = max(0.0, w.top - y1, y0 - w.bottom)
        if dx <= reach and dy <= reach and tag_matches(tag, norm_text(w.text)):
            return True
    return False


def _rot(a: np.ndarray, rot: int) -> np.ndarray:
    return np.ascontiguousarray(np.rot90(a, k=rot // 90))


def verify(page_ink: np.ndarray, hit: Hit, tpl: Template, loose: bool) -> tuple[float, float]:
    """Returns (coverage, extra) for one candidate."""
    t = _rot(tpl.ink, hit.rotation)
    x0, y0 = int(hit.x0), int(hit.y0)
    p = page_ink[y0:y0 + t.shape[0], x0:x0 + t.shape[1]]
    if p.shape != t.shape or t.sum() == 0:
        return 0.0, 1.0
    r = 2 if loose else 1
    k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * r + 1, 2 * r + 1))
    pd = cv2.dilate(p.astype(np.uint8), k).astype(bool)
    td = cv2.dilate(t.astype(np.uint8), k).astype(bool)
    coverage = float((t & pd).sum()) / float(t.sum())
    extra = float((p & ~td).sum()) / float(t.sum())
    return coverage, extra


def confidence(score: float, coverage: float, extra: float, threshold: float) -> float:
    s = (score - threshold) / max(1e-6, 1.0 - threshold)  # 0 at threshold, 1 at a perfect match
    c = 0.55 + 0.30 * s + 0.25 * (coverage - 0.85) / 0.15 - 0.6 * max(0.0, extra - 0.15)
    return float(max(0.05, min(0.99, c)))


def find_marks(page: PdfPage, gray: np.ndarray, dpi: int, templates: list[Template], threshold: float,
               exclude_pt: list[tuple[float, float, float, float]] = (), min_coverage: float = 0.8,
               loose_text: bool = False) -> list[Mark]:
    """`loose_text`: labels may crowd the symbol (standard symbols with notes written against them)."""
    raster = page.source == "raster"
    thr = threshold - (0.1 if raster else 0.0)
    prep = prepare(gray)
    page_ink = gray < INK
    # Symbols drawn on walls: match those against the page with long straight lines taken out. A symbol far
    # longer than the cut length is matched on the plain page, since its own straight strokes would be cut.
    dims = sorted(max(t.gray.shape) for t in templates) or [0]
    cut = max(40, int(3 * dims[len(dims) // 2]))
    clean = gray if raster else strip_long_lines(gray, cut)
    prep_clean, ink_clean = prepare(clean), clean < INK
    k = dpi / 72.0
    words = [] if raster else page.words
    glyph = glyph_size(words)
    by_id = {t.id: t for t in templates}
    hits: list[Hit] = []
    if raster:  # no text to find tags with: match tagged symbols whole, letters included
        templates = [t.full if t.tag and t.full is not None else t for t in templates]
        by_id = {t.id: t for t in templates}
    for tpl in templates:
        small = 2 * max(tpl.gray.shape) < cut
        src, src_ink = (prep_clean, ink_clean) if small else (prep, page_ink)
        # Letters found beside a tagged symbol back it up, so a match crowded by its label or wiring may score lower.
        for h in find(src, tpl.gray, tpl.id, thr - (0.08 if tpl.tag and not raster else 0.0)):
            cov, extra = verify(src_ink, h, tpl, loose=raster)
            if cov < (min_coverage - (0.1 if raster else 0.0)):
                continue
            box = (h.x0 / k, h.y0 / k, h.x1 / k, h.y1 / k)
            if not raster and not _text_ok(words, box, tpl, glyph, touching=not loose_text):
                continue
            if tpl.tag:
                if raster or not _tag_near(words, box, tpl.tag):
                    continue
                h.score += 0.15  # the letters confirm this variant over the plain drawing at the same spot
            if _edges_continue(page_ink, h, tpl):
                continue
            if raster and tpl.bare_text and not _isolated(page_ink, h):
                continue
            if raster and tpl.text_fine is not None and _lettering_score(page, box, tpl, 0) < TEXT_MIN:
                continue
            h.score = h.score + 0.0001 * cov  # stable tie break toward better ink agreement
            setattr(h, "_v", (cov, extra))
            hits.append(h)
    kept = _resolve(hits)
    marks: list[Mark] = []
    for h in kept:
        box = (h.x0 / k, h.y0 / k, h.x1 / k, h.y1 / k)
        cx, cy = (box[0] + box[2]) / 2, (box[1] + box[3]) / 2
        if any(e[0] <= cx <= e[2] and e[1] <= cy <= e[3] for e in exclude_pt):
            continue
        tpl = by_id[h.template]
        cov, extra = getattr(h, "_v")
        conf = confidence(h.score, cov, extra, thr)
        m = Mark(tpl, page.number, tuple(round(v, 2) for v in box), (360 - h.rotation) % 360, round(min(1.0, h.score), 4),
                 round(cov, 3), round(extra, 3), round(conf, 3))
        if words:
            tag = _circuit_near(words, box)
            if tag:
                m.tags["circuit"] = tag
        marks.append(m)
    return marks


def glyph_size(words: list[Word]) -> float:
    """Text this much bigger than the sheet's usual lettering is a symbol drawn with a symbol font (a receptacle
    whose two bars are the characters "db"), not a label."""
    sizes = sorted(w.size for w in words)
    return 1.6 * sizes[len(sizes) // 2] if sizes else float("inf")


def _fonty(t: str) -> bool:
    """Characters a symbol font uses for drawing: punctuation-like ("$", "°") or lowercase ("db"). Plain capitals
    could be a real lettered symbol ("S")."""
    return any(not c.isalnum() or c.islower() for c in t)


def _text_ok(words: list[Word], box: tuple[float, float, float, float], tpl: Template,
             glyph: float = float("inf"), touching: bool = True) -> bool:
    inside = words_in(words, box, pad=0.5)
    if not tpl.text:
        glyphs = [w for w in inside if w.size >= glyph and len(w.text) <= 3 and _fonty(w.text)]
        inside = [w for w in inside if w not in glyphs]
        words = [w for w in words_touching(words, box) if w not in glyphs]
    if tpl.tag:
        inside = [w for w in inside if not tag_matches(tpl.tag, norm_text(w.text))]
        words = [w for w in words if not tag_matches(tpl.tag, norm_text(w.text))]
    got = norm_text("".join(w.text for w in inside))
    if tpl.text:
        # The same lettered symbol can be real text in the legend and plain strokes on the plan (a circled "J").
        # With no text at the spot, a symbol that is more than its letters is trusted to the ink checks.
        if got != tpl.text and not (got == "" and not tpl.bare_text):
            return False
    elif got:
        return False
    if not touching:
        return True
    # A word that runs through the spot but is centred outside it means the "symbol" is part of a word.
    x0, y0, x1, y1 = box
    for w in words_touching(words, box):
        if w in inside:
            continue
        ox = min(w.x1, x1) - max(w.x0, x0)
        oy = min(w.bottom, y1) - max(w.top, y0)
        if ox > 0 and oy > 0 and ox * oy > 0.25 * (w.x1 - w.x0) * (w.bottom - w.top):
            return False
        # Letters drawn as strokes (an "S" switch with no text layer) match letters inside real words, so a word
        # covering much of the spot rules it out.
        if ox > 0 and oy > 0 and ox * oy > 0.3 * (x1 - x0) * (y1 - y0):
            return False
    return True


def _resolve(hits: list[Hit], contain: float = 0.6) -> list[Hit]:
    """One mark per spot. When a larger symbol contains a smaller one (an "S3" contains an "S", a GFCI contains
    a duplex), the larger wins if its strokes are all there, because it explains more of the ink."""
    kept: list[Hit] = []
    for h in sorted(hits, key=lambda h: -h.score):
        clash = None
        for i, k in enumerate(kept):
            iou, small = _overlap(h, k)
            if iou >= 0.3 or small >= contain:
                clash = i
                break
        if clash is None:
            kept.append(h)
            continue
        k = kept[clash]
        h_cov = getattr(h, "_v")[0]
        k_cov = getattr(k, "_v")[0]
        if h.area > 1.3 * k.area and h_cov >= max(0.85, k_cov - 0.03) and h.score >= k.score - 0.15:
            kept[clash] = h
    return kept


def _lettering_score(page: PdfPage, box: tuple[float, float, float, float], tpl: Template, rotation: int) -> float:
    """How well the symbol's own letters ("OS", "J") show up at this spot, read at FINE_DPI. Drawings keep
    lettering upright, so it is read at rotation 0: a rotated "OS" can pass for "SD", an upright one can't."""
    kf = FINE_DPI / 72.0
    fine = page.render_gray(FINE_DPI)
    pad = 4.0
    x0, y0 = max(0, int((box[0] - pad) * kf)), max(0, int((box[1] - pad) * kf))
    x1, y1 = int((box[2] + pad) * kf), int((box[3] + pad) * kf)
    win = prepare(fine[y0:y1, x0:x1])
    t = _rot(tpl.text_fine, rotation)
    if win.shape[0] < t.shape[0] or win.shape[1] < t.shape[1]:
        return 0.0
    return float(cv2.matchTemplate(win, t, cv2.TM_CCOEFF_NORMED).max())


def _edges_continue(page_ink: np.ndarray, h: Hit, tpl: Template) -> bool:
    """A box-shaped match whose straight edges run on past both ends is a piece of something bigger: a window in a
    wall, a cell in a table, a grid square. A real symbol's outline stops at its corners."""
    t = _rot(tpl.ink, h.rotation)
    th, tw = t.shape
    x0, y0 = int(h.x0), int(h.y0)
    H, W = page_ink.shape
    for axis in (0, 1):
        fill = t.mean(axis=1) if axis == 0 else t.mean(axis=0)  # per row (horizontal edges) / per column
        n = tw if axis == 0 else th
        L = max(4, n // 2)
        for i in np.nonzero(fill > 0.85)[0]:
            if axis == 0:
                y = y0 + int(i)
                if not 0 <= y < H:
                    continue
                band = page_ink[max(0, y - 1):y + 2]
                left = band[:, max(0, x0 - L):max(0, x0 - 1)].any(axis=0)
                right = band[:, min(W, x0 + tw + 1):min(W, x0 + tw + L)].any(axis=0)
            else:
                x = x0 + int(i)
                if not 0 <= x < W:
                    continue
                band = page_ink[:, max(0, x - 1):x + 2]
                left = band[max(0, y0 - L):max(0, y0 - 1)].any(axis=1)
                right = band[min(H, y0 + th + 1):min(H, y0 + th + L)].any(axis=1)
            if left.size and right.size and left.mean() > 0.8 and right.mean() > 0.8:
                return True
    return False


def _isolated(page_ink: np.ndarray, h: Hit) -> bool:
    """No ink right beside the spot at letter height: a lone "S", not the S inside a word."""
    x0, y0, x1, y1 = int(h.x0), int(h.y0), int(h.x1), int(h.y1)
    w, hh = x1 - x0, y1 - y0
    gap = max(2, int(0.35 * w))  # letters in a word sit closer than this; wire ends don't
    ry0, ry1 = y0 + int(0.25 * hh), y1 - int(0.25 * hh)
    for a, b in ((max(0, x0 - gap), x0 - 1), (x1 + 1, min(page_ink.shape[1], x1 + gap))):
        if b > a and page_ink[ry0:ry1, a:b].sum() > 0.04 * (b - a) * (ry1 - ry0) + 2:
            return False
    return True


def _circuit_near(words: list[Word], box: tuple[float, float, float, float], reach: float = 30.0) -> Optional[str]:
    x0, y0, x1, y1 = box
    best = None
    for w in words:
        if not CIRCUIT.match(w.text.upper()):
            continue
        dx = max(0.0, w.x0 - x1, x0 - w.x1)
        dy = max(0.0, w.top - y1, y0 - w.bottom)
        d = (dx * dx + dy * dy) ** 0.5
        if d <= reach and (best is None or d < best[0]):
            best = (d, w.text.upper())
    return best[1] if best else None


def title_block_edge(page: PdfPage, gray: Optional[np.ndarray] = None, dpi: int = 100) -> Optional[tuple[float, float, float, float]]:
    """The title block as an exclusion box: a long vertical rule in the right quarter, or a long horizontal
    rule in the bottom fifth of the sheet. None if neither is drawn."""
    w, h = page.width, page.height
    if page.source == "raster":
        return _title_block_image(gray, dpi, w, h) if gray is not None else None
    best_x = None
    best_y = None
    for x0, y0, x1, y1 in page.segments:
        if abs(x0 - x1) < 0.5 and abs(y1 - y0) > 0.7 * h and x0 > 0.72 * w and x0 < 0.98 * w:
            best_x = min(best_x or x0, x0)
        if abs(y0 - y1) < 0.5 and abs(x1 - x0) > 0.7 * w and y0 > 0.8 * h and y0 < 0.98 * h:
            best_y = min(best_y or y0, y0)
    if best_x:
        return (best_x, 0.0, w, h)
    if best_y:
        return (0.0, best_y, w, h)
    return _title_block_text(page)


def _title_block_text(page: PdfPage) -> Optional[tuple[float, float, float, float]]:
    """Title blocks drawn without a full-height rule: a column of left-aligned labels (ARCHITECT, OWNER INFO,
    PROJECT ADDRESS...) in the right eighth, running down most of the sheet."""
    w, h = page.width, page.height
    starts: dict[int, list[TextLine]] = {}
    for ln in page.lines:
        if ln.x0 > 0.88 * w:
            starts.setdefault(int(ln.x0 // 4), []).append(ln)
    best = None
    for key in starts:
        col = starts.get(key - 1, []) + starts[key] + starts.get(key + 1, [])
        if len(col) >= 6 and max(l.bottom for l in col) - min(l.top for l in col) > 0.6 * h:
            x = min(l.x0 for l in col)
            best = x if best is None else min(best, x)
    return (best - 6, 0.0, w, h) if best is not None else None


VIEW_TITLE = re.compile(r"\bPLAN$")
DEMO = re.compile(r"\b(DEMO|DEMOLITION|EXISTING)\b")


def demo_views(page: PdfPage, gray: Optional[np.ndarray], dpi: int) -> list[tuple[float, float, float, float]]:
    """Areas of demolition / existing-conditions plans drawn on the same sheet as the new-work plan. Their
    symbols are things being removed or kept, so counting them would double the takeoff.

    A view is found by its title (large text ending in PLAN, with a SCALE line under it). Side by side views are
    split at the emptiest vertical strip between their titles."""
    if page.source == "raster" or gray is None:
        return []
    sizes = sorted(l.size for l in page.lines)
    if not sizes:
        return []
    med = sizes[len(sizes) // 2]
    titles = []
    for ln in page.lines:
        if ln.size < 1.4 * med or not VIEW_TITLE.search(ln.text.strip()):
            continue
        under = [l for l in page.lines if "SCALE" in l.text.upper() and 0 <= l.top - ln.bottom < 3 * ln.size
                 and l.x0 < ln.x1 + 20 and l.x1 > ln.x0 - 20]
        if under:
            titles.append(ln)
    if len(titles) < 2 or not any(DEMO.search(t.text.upper()) for t in titles):
        return []
    k = dpi / 72.0
    ink = (gray < INK)
    out = []
    for t in titles:
        if not DEMO.search(t.text.upper()):
            continue
        row = [o for o in titles if o is not t and abs(o.top - t.top) < 4 * t.size]
        cx = (t.x0 + t.x1) / 2
        left = max([(o.x0 + o.x1) / 2 for o in row if (o.x0 + o.x1) / 2 < cx], default=None)
        right = min([(o.x0 + o.x1) / 2 for o in row if (o.x0 + o.x1) / 2 > cx], default=None)
        above = [o.bottom for o in titles if o.bottom < t.top - 4 * t.size and o.x1 > t.x0 and o.x0 < t.x1]
        y0 = max(above, default=0.0)
        y1 = t.bottom + 3 * t.size

        def gap(a: float, b: float) -> float:
            cols = ink[int(y0 * k):int(t.top * k), int(a * k):int(b * k)].mean(axis=0)
            if cols.size == 0:
                return (a + b) / 2
            sm = np.convolve(cols, np.ones(9) / 9, mode="same")
            low = np.flatnonzero(sm <= sm.min() + 1e-3)
            runs = np.split(low, np.flatnonzero(np.diff(low) > 1) + 1)
            run = max(runs, key=len)
            return a + float(run[len(run) // 2]) / k

        x0 = gap(left, cx) if left is not None else 0.0
        x1 = gap(cx, right) if right is not None else page.width
        out.append((x0, y0, x1, y1))
    return out


def _title_block_image(gray: np.ndarray, dpi: int, w: float, h: float) -> Optional[tuple[float, float, float, float]]:
    """Same idea on a scan: the leftmost column in the right quarter that is inked for most of the page height.
    Morphological opening with a tall thin kernel keeps only long vertical strokes, so text doesn't count."""
    k = dpi / 72.0
    ink = (gray < INK).astype(np.uint8)
    H, W = ink.shape
    x_from = int(0.72 * W)
    tall = cv2.morphologyEx(ink[:, x_from:int(0.98 * W)], cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_RECT, (1, max(20, H // 8))))
    # Allow a scan's slight skew: count the column's long strokes plus its neighbours.
    frac = cv2.dilate(tall, np.ones((1, 5), np.uint8)).mean(axis=0)
    cols = np.nonzero(frac > 0.6)[0]
    if cols.size:
        return ((x_from + cols.min() - 3) / k, 0.0, w, h)
    y_from = int(0.8 * H)
    wide = cv2.morphologyEx(ink[y_from:int(0.98 * H), :], cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_RECT, (max(20, W // 8), 1)))
    frac = cv2.dilate(wide, np.ones((5, 1), np.uint8)).mean(axis=1)
    rows = np.nonzero(frac > 0.6)[0]
    if rows.size:
        return (0.0, (y_from + rows.min() - 3) / k, w, h)
    return None


def crop_png(gray: np.ndarray, dpi: int, bbox_pt: tuple[float, float, float, float], pad_pt: float = 8.0) -> bytes:
    k = dpi / 72.0
    x0, y0, x1, y1 = bbox_pt
    a = gray[max(0, int((y0 - pad_pt) * k)):int((y1 + pad_pt) * k), max(0, int((x0 - pad_pt) * k)):int((x1 + pad_pt) * k)]
    ok, buf = cv2.imencode(".png", a)
    return buf.tobytes() if ok else b""
