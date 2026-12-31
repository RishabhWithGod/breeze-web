"""Counts symbols on plan sheets by matching them against example images (legend rows or a clicked example)."""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Optional

import cv2
import numpy as np

from . import match
from .pdfdoc import PdfPage, Word

CIRCUIT = re.compile(r"^(?:[A-Z]{1,4}\d?[-.])?\d{1,3}(?:[,/&]\d{1,3})*$")
MODIFIER = re.compile(r"^(GFI|GFCI|WP|EM|IG|USB|NL|TR|WR|DED|C)$")
FIXTURE_TYPE = re.compile(r"^[A-Z]{1,2}\d{0,2}[A-Z]?$")


@dataclass
class Symbol:
    """One thing to look for: a legend row or a clicked example."""
    id: str
    name: str
    kind: str
    category: str
    template: np.ndarray  # grayscale at the match DPI, not yet blurred
    words_inside: set[str] = field(default_factory=set)
    method: str = "legend_match"
    text_main: Optional[str] = None  # set for symbols that are just characters, like S or S3
    text_small: frozenset[str] = frozenset()  # superscripts drawn with it, like the 3 of a three-way switch
    from_schedule: bool = False  # a fixture drawing cut from the fixture schedule


@dataclass
class Found:
    symbol: Symbol
    page: int
    bbox_pt: tuple[float, float, float, float]
    rotation: int
    score: float
    tags: dict[str, str]


def find_symbols(page: PdfPage, symbols: list[Symbol], dpi: int, threshold: float, img=None) -> list[match.Hit]:
    """The shape matcher's raw hits for these (non-text) symbols on one page: the slow part of counting.
    Each symbol is searched on its own, so symbols can be split across processes and the hits joined."""
    k = dpi / 72.0
    img = img or match.PageImage(page.render_gray(dpi))
    hits: list[match.Hit] = []
    for s in symbols:
        hits += match.find(img, match.prepare(s.template), s.id, _threshold_for(s, k, threshold))
    return hits


def count_page(page: PdfPage, symbols: list[Symbol], dpi: int, threshold: float,
               exclude_pt: list[tuple[float, float, float, float]] = (), hits: Optional[list] = None) -> list[Found]:
    """Counts on one page. hits: the shape matcher's hits for the page's non-text symbols, when they were
    already found elsewhere (find_symbols, in symbol order)."""
    out = _one_per_spot([f for s in symbols if s.text_main for f in count_text(page, s, exclude_pt)])
    symbols = [s for s in symbols if not s.text_main]
    if not symbols:
        return out
    k = dpi / 72.0
    img = match.PageImage(page.render_gray(dpi))
    by_id = {s.id: s for s in symbols}
    if hits is None:
        hits = find_symbols(page, symbols, dpi, threshold, img)
    hits = [h for h in hits if not _excluded(h, k, exclude_pt) and not _on_text(h, k, page.words, by_id[h.template])]
    shapes = []
    for h in match.resolve(hits):
        s = by_id[h.template]
        bbox = (h.x0 / k, h.y0 / k, h.x1 / k, h.y1 / k)
        s = _labelled_variant(s, bbox, page.words, symbols)
        shapes.append(Found(s, page.number, bbox, h.rotation, h.score, tags_near(bbox, page.words, s.words_inside)))
    shapes += _by_label(page, img, k, symbols, shapes, exclude_pt)
    # a letter inside a shape that carries that letter (the S of a smoke detector) is not a switch
    out = [f for f in out if not any(f.symbol.text_main in g.symbol.words_inside and _centre_in(f.bbox_pt, g.bbox_pt) for g in shapes)]
    return out + shapes


def _one_per_spot(found: list[Found]) -> list[Found]:
    """Two legend rows drawn with the same characters (MS for a 120 V and a 600 V manual motor switch)
    find the same marks on the plan: each mark counts once, for the first of those rows in the legend.
    On Aldi both rows counted the same 12 switches."""
    seen: set[tuple[int, int, int, int]] = set()
    out = []
    for f in found:
        key = tuple(round(v) for v in f.bbox_pt)
        if key in seen:
            continue
        seen.add(key)
        out.append(f)
    return out


LABEL_WINDOW_PT = 40.0
LABEL_THRESHOLD = 0.65


_DRAWN_WITH: dict[tuple[int, int], bool] = {}


def _drawn_with(base: Symbol, variant: Symbol) -> bool:
    """True when the variant's legend picture is the base's picture plus its label (a duplex with GFI
    beside it), not a different outlet (a double duplex) that happens to carry the same label."""
    key = (id(base.template), id(variant.template))
    if key not in _DRAWN_WITH:
        b, v = match.prepare(base.template), match.prepare(variant.template)
        ok = b.shape[0] <= v.shape[0] and b.shape[1] <= v.shape[1] and b.std() >= 8
        if ok:
            ok = float(cv2.matchTemplate(v, b, cv2.TM_CCOEFF_NORMED).max()) >= 0.8
        if len(_DRAWN_WITH) > 4096:
            _DRAWN_WITH.clear()
        _DRAWN_WITH[key] = ok
    return _DRAWN_WITH[key]


def _by_label(page: PdfPage, img: "match.PageImage", k: float, symbols: list[Symbol], found: list[Found],
              exclude_pt: list[tuple[float, float, float, float]]) -> list[Found]:
    """Outlets drawn over counter edges or walls score low against the legend picture, but their label
    (GFI, 220) says one is there: look for the plain outlet right beside each label no found outlet owns."""
    plain = [s for s in symbols if s.kind in OUTLET_KINDS and not s.words_inside and not s.text_main and s.template.size > 1]
    variants = [o for o in symbols if o.kind in OUTLET_KINDS and o.words_inside and not o.text_main
                and _names_outlet(o.words_inside)]
    plain = [s for s in plain if any(_drawn_with(s, o) for o in variants)]
    labels = {w for o in variants for w in o.words_inside}
    if not plain or not labels:
        return []
    rotated = [(s, match._rotations(match.prepare(s.template), (0, 90, 180, 270))) for s in plain]
    outlets = [f for f in found if f.symbol.kind in OUTLET_KINDS]
    out: list[Found] = []
    H, W = img.full.shape
    for w in page.words:
        if w.text.upper() not in labels:
            continue
        cx, cy = (w.x0 + w.x1) / 2, (w.top + w.bottom) / 2
        if any(r[0] <= cx <= r[2] and r[1] <= cy <= r[3] for r in exclude_pt):
            continue
        owned = False
        for f in outlets + out:
            b = f.bbox_pt
            r = 1.5 * max(b[2] - b[0], b[3] - b[1]) + 10
            if ((b[0] + b[2]) / 2 - cx) ** 2 + ((b[1] + b[3]) / 2 - cy) ** 2 <= r * r:
                owned = True
                break
        if owned:
            continue
        x0, y0 = max(0, int((cx - LABEL_WINDOW_PT) * k)), max(0, int((cy - LABEL_WINDOW_PT) * k))
        roi = img.full[y0:min(H, int((cy + LABEL_WINDOW_PT) * k)), x0:min(W, int((cx + LABEL_WINDOW_PT) * k))]
        best = None
        for s, rots in rotated:
            for rot, tpl in rots:
                if roi.shape[0] < tpl.shape[0] or roi.shape[1] < tpl.shape[1]:
                    continue
                res = cv2.matchTemplate(roi, tpl, cv2.TM_CCOEFF_NORMED)
                _, sc, _, (bx, by) = cv2.minMaxLoc(res)
                if sc >= LABEL_THRESHOLD and (best is None or sc > best[0]):
                    th, tw = tpl.shape
                    best = (sc, rot, s, ((x0 + bx) / k, (y0 + by) / k, (x0 + bx + tw) / k, (y0 + by + th) / k))
        if best:
            sc, rot, s, bbox = best
            if any(_centre_in(bbox, f.bbox_pt) or _centre_in(f.bbox_pt, bbox) for f in found + out):
                continue
            v = _labelled_variant(s, bbox, page.words, symbols)
            out.append(Found(v, page.number, bbox, rot, float(sc), tags_near(bbox, page.words, v.words_inside)))
    return out


def _centre_in(a: tuple[float, float, float, float], b: tuple[float, float, float, float]) -> bool:
    cx, cy = (a[0] + a[2]) / 2, (a[1] + a[3]) / 2
    return b[0] <= cx <= b[2] and b[1] <= cy <= b[3]


OUTLET_KINDS = ("receptacle", "gfci")


def _labelled_variant(s: Symbol, bbox: tuple[float, float, float, float], words: list[Word], symbols: list[Symbol]) -> Symbol:
    """A plain outlet with a label beside it (GFI, 220, GFI/ WP) is the legend row drawn as that outlet plus
    that label, when the legend has one: the label sits a little differently on each outlet, so the row's
    own picture often misses."""
    if s.kind not in OUTLET_KINDS or s.words_inside:
        return s
    w_, h_ = bbox[2] - bbox[0], bbox[3] - bbox[1]
    r = 1.5 * max(w_, h_) + 10
    cx, cy = (bbox[0] + bbox[2]) / 2, (bbox[1] + bbox[3]) / 2
    near = {w.text.upper() for w in words if len(w.text) <= 5
            and (((w.x0 + w.x1) / 2 - cx) ** 2 + ((w.top + w.bottom) / 2 - cy) ** 2) ** 0.5 <= r}
    best = None
    for o in symbols:
        if o is s or o.kind not in OUTLET_KINDS or not o.words_inside or o.text_main or not o.words_inside <= near \
                or not _names_outlet(o.words_inside) or not _drawn_with(s, o):
            continue
        rank = (len(o.words_inside), o.kind == "gfci")
        if best is None or rank > best[0]:
            best = (rank, o)
    return best[1] if best else s


def _excluded(h: match.Hit, k: float, rects: list[tuple[float, float, float, float]]) -> bool:
    cx, cy = (h.x0 + h.x1) / 2 / k, (h.y0 + h.y1) / 2 / k
    return any(r[0] <= cx <= r[2] and r[1] <= cy <= r[3] for r in rects)


def _on_text(h: match.Hit, k: float, words: list[Word], s: Symbol) -> bool:
    """True when the hit sits on ordinary text (a letter in a room name), not on a symbol."""
    x0, y0, x1, y1 = h.x0 / k, h.y0 / k, h.x1 / k, h.y1 / k
    for w in words:
        if len(w.text) < 3 or w.text.upper() in s.words_inside or _label(w.text):
            continue
        cx, cy = (w.x0 + w.x1) / 2, (w.top + w.bottom) / 2
        if x0 <= cx <= x1 and y0 <= cy <= y1:
            return True
        # a symbol shaped like a letter ($ and S) found on the first letter of a word
        ow = min(x1, w.x1) - max(x0, w.x0)
        oh = min(y1, w.bottom) - max(y0, w.top)
        if ow > 0 and oh > 0 and ow * oh > 0.4 * (x1 - x0) * (y1 - y0):
            return True
    return False


def _names_outlet(words: set[str]) -> bool:
    """A legend row's label that says which outlet it is (GFI, 220), not only how it is covered (WP),
    and is long enough not to be a stray letter (C)."""
    ok = [w for w in words if _label(w) and len(w.strip("/")) >= 2]
    return len(ok) == len(words) and any(w.strip("/") in ("GFI", "GFCI") or w.isdigit() for w in ok)


def _label(text: str) -> bool:
    """A label written beside a device (GFI, WP, 220), not a word the device was matched on top of."""
    t = text.upper().strip("/,;:")
    return bool(MODIFIER.match(t)) or (t.isdigit() and len(t) <= 3)


def tags_near(bbox: tuple[float, float, float, float], words: list[Word], own: set[str]) -> dict[str, str]:
    """Circuit numbers, modifiers (GFI, WP) and fixture type letters written next to a symbol."""
    w_, h_ = bbox[2] - bbox[0], bbox[3] - bbox[1]
    r = 1.5 * max(w_, h_) + 10
    cx, cy = (bbox[0] + bbox[2]) / 2, (bbox[1] + bbox[3]) / 2
    near = []
    for w in words:
        wx, wy = (w.x0 + w.x1) / 2, (w.top + w.bottom) / 2
        d = ((wx - cx) ** 2 + (wy - cy) ** 2) ** 0.5
        if d <= r and w.text.upper() not in own:
            near.append((d, w.text.strip(",;:").upper()))
    tags: dict[str, str] = {}
    for _, t in sorted(near):
        if "modifier" not in tags and MODIFIER.match(t):
            tags["modifier"] = t
        elif "circuit" not in tags and CIRCUIT.match(t) and any(c.isdigit() for c in t):
            tags["circuit"] = t
        elif "type" not in tags and FIXTURE_TYPE.match(t) and len(t) <= 3:
            tags["type"] = t
    return tags


SMALL_INK_PT2 = 35.0  # a symbol with less ink than this (a $, a dot, an arrowhead) looks like many things


def _threshold_for(s: Symbol, k: float, threshold: float) -> float:
    ink_pt2 = float((s.template < match.INK).sum()) / (k * k)
    return max(threshold, 0.92) if ink_pt2 < SMALL_INK_PT2 else threshold


def confidence(score: float, threshold: float, template: Optional[np.ndarray] = None) -> float:
    """Maps a match score onto 0.5..0.99. Uncalibrated until we have labeled test drawings."""
    c = 0.5 + (score - threshold) / max(1e-6, 1 - threshold) * 0.49
    if template is not None and min(template.shape) < 14:
        c -= 0.1  # tiny symbols are easy to confuse
    return round(max(0.05, min(0.99, c)), 2)


def text_symbol(words: list[Word]) -> tuple[str, frozenset[str]]:
    """The main character(s) of a text symbol, and the small marks drawn with it."""
    main = max(words, key=lambda w: (w.size, len(w.text)))
    return main.text.upper(), frozenset(w.text.upper() for w in words if w is not main)


def count_text(page: PdfPage, s: Symbol, exclude_pt: list[tuple[float, float, float, float]] = ()) -> list[Found]:
    """Counts a symbol drawn as characters (S, S3, SD) by finding the same characters on the plan,
    with the same small marks beside them, and not inside a sentence."""
    in_sentence = {id(w) for ln in page.lines if len(ln.words) > 2 for w in ln.words}
    out = []
    for w in page.words:
        t = w.text.upper()
        n = len(t) // len(s.text_main) if s.text_main and t == s.text_main * max(1, len(t) // len(s.text_main)) else 0
        if not n or id(w) in in_sentence or (n > 1 and len(s.text_main) > 1):
            continue
        cx, cy = (w.x0 + w.x1) / 2, (w.top + w.bottom) / 2
        if any(r[0] <= cx <= r[2] and r[1] <= cy <= r[3] for r in exclude_pt):
            continue
        r = 1.3 * w.size
        small = frozenset(o.text.upper() for o in page.words if o is not w and o.text.isalnum() and o.size < w.size * 0.9
                          and o.x0 >= w.x0 - 1 and o.x0 <= w.x1 + r and abs((o.top + o.bottom) / 2 - cy) <= r)
        if small != s.text_small:
            # a bank of switches written SS with a 3 by one of them: the others are plain switches
            if not (n > 1 and not s.text_small and len(small) == 1):
                continue
            n -= 1
        elif n > 1 and s.text_small:
            n = 1  # SS3: one three-way switch, the rest are counted as plain switches
        step = (w.x1 - w.x0) / max(1, len(t) // len(s.text_main))
        for i in range(n):
            bbox = (w.x0 + i * step, w.top, w.x0 + (i + 1) * step, w.bottom)
            out.append(Found(s, page.number, bbox, 0, 0.9, tags_near(bbox, page.words, {s.text_main} | set(s.text_small))))
    return out
