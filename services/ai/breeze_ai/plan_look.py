"""The AI's plan look: The AI reads each power plan piece by piece and points at every legend device it sees.
Points the image matcher already found are left alone; the rest are added as 'plan_look' items for review.
This catches devices the matcher misses (bold symbols over wall hatching, crowded walls)."""
from __future__ import annotations

import logging
import os
from concurrent.futures import ThreadPoolExecutor

import numpy as np
from typing import Optional

from .count import Found, Symbol
from .llm import AIProvider
from .pdfdoc import PdfPage
from .schema import Sheet

log = logging.getLogger(__name__)

LOOK_KINDS = ("receptacle", "gfci", "switch", "junction", "troffer", "exit")
TILE_PX = 1200
OVERLAP_PX = 120
LOOK_DPI = 150
MAX_TILES_PER_PAGE = 36  # a full 30x42 sheet is 30 tiles at LOOK_DPI; 24 skipped every E1-size plan
MAX_PAGES = 12
WORKERS = max(1, int(os.environ.get("AI_PARALLEL", "32")))  # The AI requests in flight at once; each waits on the network
TAG_REACH_PT = 40.0
PASSES = 2  # independent the AI looks per sheet


def _tiles(sheet: Sheet, k: float, shape: tuple[int, int], shift: int = 0) -> list[tuple[int, int, int, int]]:
    """Tile boxes in pixels covering the sheet's plan drawings (not demolition plans). `shift` moves
    the grid so a second look sees every device away from the first look's tile edges."""
    h, w = shape
    regions = [v.bboxPt for v in sheet.viewports if v.kind != "demo"]
    out = []
    step = TILE_PX - OVERLAP_PX
    for r in regions:
        x0, y0 = max(0, int(r[0] * k) - shift), max(0, int(r[1] * k) - shift)
        x1, y1 = min(w, int(r[2] * k)), min(h, int(r[3] * k))
        for ty in range(y0, max(y0 + 1, y1 - OVERLAP_PX), step):
            for tx in range(x0, max(x0 + 1, x1 - OVERLAP_PX), step):
                out.append((tx, ty, min(w, tx + TILE_PX), min(h, ty + TILE_PX)))
    return out


def _size_pt(sym: Symbol, match_dpi: int) -> float:
    return max(sym.template.shape) * 72.0 / match_dpi if sym.template.size > 1 else 12.0


def plan_look(llm: AIProvider, pages: list[PdfPage], sheets: dict[int, Sheet], symbols: list[Symbol],
              found: list[Found], match_dpi: int, passes: int = PASSES) -> tuple[list[Found], int, int]:
    """The AI looks at every power plan `passes` times, on tile grids shifted against each other, so
    each look is independent. Every matcher find gets a vote count in tags["votes"]: 1 for the
    matcher plus one per the AI look that saw the same device. Devices only the AI saw are returned
    as new finds with their own vote count. Returns (new finds, matcher finds the AI also saw, pages)."""
    syms = [s for s in symbols if s.kind in LOOK_KINDS and s.template.size > 1]
    if not syms:
        return [], 0, 0
    legend = [(s.name[:80], s.template) for s in syms]
    k = LOOK_DPI / 72.0
    jobs = []  # (pass, page number, tile box px, tile image)
    looked: set[int] = set()
    for page in pages:
        if len(looked) >= MAX_PAGES:
            break
        sheet = sheets.get(page.number)
        if sheet is None or not sheet.viewports:
            continue
        gray = page.render_gray(LOOK_DPI)
        grids = [_tiles(sheet, k, gray.shape, shift=(TILE_PX // 2) * p) for p in range(passes)]
        if not grids[0] or len(grids[0]) > MAX_TILES_PER_PAGE:
            log.info("plan look skipped p%s: %d tiles", page.number, len(grids[0]))
            continue
        looked.add(page.number)
        for p, boxes in enumerate(grids):
            for b in boxes:
                jobs.append((p, page.number, b, np.ascontiguousarray(gray[b[1]:b[3], b[0]:b[2]])))
        page.release()

    def ask(job):
        p, num, b, img = job
        try:
            return p, num, b, llm.find_symbols(legend, img)
        except Exception as e:  # a failed tile never fails the job
            log.warning("plan look failed on p%s: %s", num, e)
            return p, num, b, None

    with ThreadPoolExecutor(WORKERS) as ex:
        answers = list(ex.map(ask, jobs))
    if jobs and all(a[3] is None for a in answers):
        raise RuntimeError("every plan look request failed")

    # each look's points in page coordinates, one per device (tiles overlap)
    looks: list[list[tuple[int, Symbol, float, float]]] = [[] for _ in range(passes)]
    for p, num, b, ans in answers:
        for a in ans or []:
            i = a.get("symbol")
            if not isinstance(i, int) or not 0 <= i < len(syms):
                continue
            x = (b[0] + min(1000, max(0, a["x"])) / 1000 * (b[2] - b[0])) / k
            y = (b[1] + min(1000, max(0, a["y"])) / 1000 * (b[3] - b[1])) / k
            s = syms[i]
            r = 0.8 * _size_pt(s, match_dpi)
            if any(q[0] == num and q[1].id == s.id and abs(q[2] - x) < r and abs(q[3] - y) < r for q in looks[p]):
                continue
            looks[p].append((num, s, x, y))

    def near(num: int, x: float, y: float, r: float, f: Found) -> bool:
        if f.symbol.method == "tag_count":
            r = max(r, TAG_REACH_PT)  # a type tag is written beside its light, not on it
        return (f.page == num and abs((f.bbox_pt[0] + f.bbox_pt[2]) / 2 - x) < r
                and abs((f.bbox_pt[1] + f.bbox_pt[3]) / 2 - y) < r)

    # votes on the matcher's finds (only on sheets the AI looked at)
    # only finds of a symbol the AI was shown get a vote: lights counted by type tag count when
    # The AI saw the fixture schedule's drawings
    shown = {s.id for s in syms}
    tags_shown = any(s.from_schedule for s in syms)
    mine = [f for f in found if f.page in looked and f.symbol.kind in LOOK_KINDS
            and (f.symbol.id in shown or (f.symbol.method == "tag_count" and tags_shown and "votes" not in f.tags))]
    for f in mine:
        f.tags["votes"] = "1"
    new: list[Found] = []
    seen: set[int] = set()
    for p, pts in enumerate(looks):
        for num, s, x, y in pts:
            r = 1.2 * _size_pt(s, match_dpi)
            hit = _pick(s, [f for f in mine if near(num, x, y, r, f)])
            if hit is not None:
                hit.tags["votes"] = str(int(hit.tags["votes"]) + 1)
                seen.add(id(hit))
                continue
            other = next((f for f in new if near(num, x, y, r, f)), None)
            if other is not None:
                if other.tags.get("look") != str(p):
                    other.tags["votes"] = str(int(other.tags["votes"]) + 1)
                continue
            half = _size_pt(s, match_dpi) / 2
            new.append(Found(s, num, (x - half, y - half, x + half, y + half), 0, 0.0,
                             {"by": "ai", "votes": "1", "look": str(p)}))
    for f in new:
        f.tags.pop("look", None)
    _one_weak_per_device(mine, match_dpi)
    return new, len(seen), len(looked)


def _family(kind: str) -> str:
    return "receptacle" if kind == "gfci" else kind


def _pick(s, near_finds: list[Found]) -> Optional[Found]:
    """The matcher find a look's point votes for. A real match comes first. A weak match
    (pipeline._weak_candidates) of the symbol the look named comes next, then a weak match of a symbol of
    the same family: a duplex and an isolated-ground duplex look nearly alike, and on Aldi the look named
    the other one at 6 of 48 receptacles, so the right weak match went unvoted and the device uncounted.
    Among weak matches, one that already has a vote is preferred, so both looks land on the same one."""
    strong = [f for f in near_finds if not f.tags.get("weak")]
    if strong:
        return strong[0]
    weak = [f for f in near_finds if _family(f.symbol.kind) == _family(s.kind)]
    if not weak:
        return None
    return max(weak, key=lambda f: (f.symbol.id == s.id, int(f.tags.get("votes", "0")), f.score))


def _one_weak_per_device(mine: list[Found], match_dpi: int) -> None:
    """Weak matches of several symbols can sit on one device; only the best-backed one keeps its votes,
    so a device is never counted twice."""
    weak = sorted((f for f in mine if f.tags.get("weak") and int(f.tags.get("votes", "1")) > 1),
                  key=lambda f: (-int(f.tags["votes"]), -f.score))
    kept: list[Found] = []
    for f in weak:
        cx, cy = (f.bbox_pt[0] + f.bbox_pt[2]) / 2, (f.bbox_pt[1] + f.bbox_pt[3]) / 2
        r = 0.6 * _size_pt(f.symbol, match_dpi)
        if any(k.page == f.page and abs((k.bbox_pt[0] + k.bbox_pt[2]) / 2 - cx) < r
               and abs((k.bbox_pt[1] + k.bbox_pt[3]) / 2 - cy) < r for k in kept):
            f.tags["votes"] = "1"
        else:
            kept.append(f)
