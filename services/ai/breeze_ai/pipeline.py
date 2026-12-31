"""The two jobs: analyze a whole drawing set, and find everything that looks like one clicked example."""
from __future__ import annotations

import logging
import multiprocessing as mp
import os
import re
import time
from collections import defaultdict
from concurrent.futures import ProcessPoolExecutor, ThreadPoolExecutor, as_completed
from concurrent.futures.process import BrokenProcessPool
from dataclasses import replace
from datetime import datetime, timezone
from typing import Callable, Optional

import cv2
import numpy as np

from . import MODEL_VERSION
from .count import Found, Symbol, confidence, count_page, find_symbols, text_symbol
from .fixtures import FixtureType, find_tags, plan_types, schedule_types
from .kinds import kind_for
from .legend import LegendBlock, find_legends
from .llm import AIProvider, LlmError
from .match import ink_bbox
from .pdfdoc import PdfDoc, PdfPage
from .auto_legend import build_legend
from .fixture_look import fixture_look as _fixture_look
from .plan_look import PASSES, WORKERS as LOOK_WORKERS, plan_look as _plan_look
from .schema import (AnalyzeResult, Example, FindSimilarResult, FixtureInfo, Item, LegendSymbol, Line, PanelCircuit,
                     PanelSchedule, ScaleInfo, Sheet, Stats, Viewport, Warning)
from .sheets import ELECTRICAL, SheetInfo, View, find_views, maybe_electrical, mentions_electrical, read_sheet, skim_sheet
from .storage import Storage

log = logging.getLogger(__name__)

Progress = Callable[[str, int], None]
CATEGORY_FOR_KIND = {"panel": "Equipment", "breaker": "Equipment", "junction": "Conduit & Fittings",
                     "pullbox": "Conduit & Fittings", "groundrod": "Grounding", "lightningrod": "Grounding"}
SETTLED = 0.9      # counts at or above this need no review: three looks agreed, or a close-up check confirmed
VERIFY_BATCH = 16
VERIFY_DPI = 200   # close-up checks are cut from a sharper render than matching uses
VERIFY_MAX = 2000  # close-up checks per job (about 135 calls; the 26-page set needed more than 600)
PASSES_TOTAL = PASSES + 1  # the shape matcher plus the AI's looks
MAX_PER_SHEET = 250  # more hits than this for one symbol on one sheet means the symbol is too plain to count
DEVICE_KINDS = ("receptacle", "gfci", "switch", "junction")  # a legend with none of these lists no devices
LINEAR_KINDS = ("conduit", "wire", "mc", "groundwire", "groundring")  # measured as runs, never counted as symbols


class JobError(Exception):
    def __init__(self, code: str, message: str, stage: str, retryable: bool = False):
        super().__init__(message)
        self.code, self.message, self.stage, self.retryable = code, message, stage, retryable


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _png(gray: np.ndarray) -> bytes:
    ok, buf = cv2.imencode(".png", gray)
    return buf.tobytes()


def open_pdf(data: bytes) -> PdfDoc:
    try:
        return PdfDoc(data)
    except Exception as e:  # pdfium and pdfminer raise many types
        raise JobError("PDF_UNREADABLE", "This file could not be opened as a PDF. It may be damaged or password protected.", "preflight") from e


# Reading each sheet (text layer or text recognition, title block, views, the review image) is CPU work that
# runs in pure Python, so sheets are read in separate processes, several at once. SHEET_WORKERS caps it.
SHEET_WORKERS = max(1, int(os.environ.get("SHEET_WORKERS") or min(8, os.cpu_count() or 1)))
_sheet_doc: Optional[PdfDoc] = None
_sheet_dpi = 150


def _sheet_init(data: bytes, dpi: int, ocr_threads: int) -> None:
    global _sheet_doc, _sheet_dpi
    # share the cores between the sheet workers instead of each text-recognition run taking them all
    os.environ.setdefault("OCR_THREADS", str(ocr_threads))
    _sheet_doc, _sheet_dpi = PdfDoc(data), dpi


def _do_sheet(page: PdfPage, mode: str, dpi: int):
    """One sheet: "read" reads it fully; "skim" leaves it at the quick look (another trade's sheet).
    Returns (read, info, views, png, words, source, ocr_used)."""
    if mode == "skim":
        # no review image either: nothing is counted on it, and the review screen draws the PDF itself
        return False, None, [], None, None, None, False
    info = read_sheet(page)
    views = find_views(page, info)
    png = page.render_png(dpi)
    out = (True, info, views, png, page.words, page.source, page.ocr_used)
    page.release()
    return out


def _read_sheet_at(index: int, mode: str = "read"):
    """One sheet, read in a worker process: what the main process needs from it, ready to pickle."""
    return _do_sheet(_sheet_doc.pages[index], mode, _sheet_dpi)


def _triage(doc: PdfDoc) -> tuple[dict[int, str], dict[int, tuple]]:
    """Looks over every sheet's text layer (well under a second a sheet) to decide which sheets to read.
    Only electrical sheets are ever searched for legends and counted, so a sheet is left unread only when its
    text layer clearly says it is another trade's: a sheet number of another discipline (A-101, M-200, P1.0)
    and a title that doesn't name electrical work. Whenever there is any doubt the sheet is read in full, as
    before: no sheet number, a title naming lighting, power, fire alarm, low voltage and the like, or lettering
    drawn as shapes (its text recognition could read differently). A set with no sheet that looks electrical
    is read in full."""
    quick: dict[int, tuple] = {}
    for page in doc.pages:
        try:
            ws = page.quick_words()
            quick[page.index] = (ws, skim_sheet(page, ws), page.looks_drawn_text(ws))
        except Exception as e:
            log.warning("quick look failed on page %s: %s", page.number, e)
    if len(quick) < len(doc.pages) or not any(maybe_electrical(info) for _, info, _ in quick.values()):
        return {p.index: "read" for p in doc.pages}, quick
    modes = {}
    for i, (ws, info, drawn) in quick.items():
        other_trade = info.discipline is not None and not maybe_electrical(info) and not drawn and not mentions_electrical(doc.pages[i], info, ws)
        modes[i] = "skim" if other_trade else "read"
    return modes, quick


def _find_at(index: int, symbols, dpi: int, threshold: float):
    """The shape matcher's hits for some of the symbols on one plan sheet, in a worker process."""
    page = _sheet_doc.pages[index]
    hits = find_symbols(page, symbols, dpi, threshold)
    page.release_renders()
    return hits


def _count_pages(data: bytes, jobs: list[tuple[PdfPage, list]], symbols, dpi: int, threshold: float):
    """Yields (page, hits) in page order. The slow part (each symbol searched over each sheet) is split
    into pieces of a few symbols on one sheet, run on every core at once, so one busy sheet or a long
    legend no longer holds the rest up; each sheet is then finished in this process with its hits."""
    shapes = [s for s in symbols if not s.text_main]
    workers = min(SHEET_WORKERS, max(1, len(jobs) * len(shapes)))
    done = 0
    if workers > 1 and shapes:
        try:
            # about three pieces per core in all, at least 2 symbols each
            per = max(2, -(-len(shapes) * len(jobs) // (workers * 3)))
            chunks = [shapes[i:i + per] for i in range(0, len(shapes), per)]
            ctx = mp.get_context("spawn")
            with ProcessPoolExecutor(workers, mp_context=ctx, initializer=_sheet_init, initargs=(data, dpi, 1)) as ex:
                futs = [[ex.submit(_find_at, page.index, c, dpi, threshold) for c in chunks] for page, _ in jobs]
                for (page, excl), parts in zip(jobs, futs):
                    hits = [h for f in parts for h in f.result()]
                    yield page, count_page(page, symbols, dpi, threshold, excl, hits=hits)
                    page.release()
                    done += 1
            return
        except BrokenProcessPool:
            log.warning("count workers stopped; counting sheets one at a time")
    for page, excl in jobs[done:]:
        yield page, count_page(page, symbols, dpi, threshold, excl)


def _read_sheets(data: bytes, doc: PdfDoc, render_dpi: int):
    """Yields (page, info, views, png) as sheets finish, reading several sheets at once on big sets.
    Falls back to one at a time if worker processes can't start."""
    n = len(doc.pages)
    modes, quick = _triage(doc)
    skimmed = sum(1 for m in modes.values() if m != "read")
    if skimmed:
        log.info("reading %d of %d sheets in full (the rest are other trades)", n - skimmed, n)

    def finish(page: PdfPage, res):
        read, info, views, png, words, source, ocr_used = res
        if read:
            page.__dict__["words"], page.__dict__["source"], page.ocr_used = words, source, ocr_used
        else:
            ws, info, _ = quick[page.index]
            page.skimmed = True
            page.__dict__["words"], page.__dict__["source"] = ws, "vector"
        return page, info, views, png

    workers = min(SHEET_WORKERS, n)
    done: set[int] = set()
    if workers > 1 and n >= 3:
        try:
            ctx = mp.get_context("spawn")  # a fresh process: no threads or open handles carried over
            with ProcessPoolExecutor(workers, mp_context=ctx, initializer=_sheet_init, initargs=(data, render_dpi, max(1, (os.cpu_count() or 1) // workers))) as ex:
                # the slowest sheets first, so a long one doesn't start last and hold everything up
                order = sorted(range(n), key=lambda i: modes[i] != "read")
                futs = {ex.submit(_read_sheet_at, i, modes[i]): i for i in order}
                # as each sheet finishes (not in page order), so progress moves steadily on big sets
                for fut in as_completed(futs):
                    i = futs[fut]
                    yield finish(doc.pages[i], fut.result())
                    done.add(i)
            return
        except BrokenProcessPool:
            log.warning("sheet workers stopped; reading sheets one at a time")
            # pages already yielded keep their results; the rest are read below
    for page in doc.pages:
        if page.index not in done:
            yield finish(page, _do_sheet(page, modes[page.index], render_dpi))


def _match_dpi_for(pages: list[PdfPage], base: int) -> int:
    """Half-size prints shrink symbols to a few pixels at the base DPI, too small to match.
    Raises the DPI so typical note text renders at its full-size height (about 6 pt)."""
    sizes = sorted(w.bottom - w.top for p in pages if p.readable for w in p.words)
    if not sizes:
        return base
    median = sizes[len(sizes) // 2]
    return int(base * min(3.0, max(1.0, 6.0 / max(median, 0.5))))


def _scale_info(sc, conf: float) -> ScaleInfo:
    return ScaleInfo(text=sc.text if sc else None, ftPerPt=sc.ft_per_pt if sc else None, nts=bool(sc and sc.nts),
                     method="sheet_text" if sc else "none", confidence=conf if sc else 0.0)


def _sheet_model(page: PdfPage, info: SheetInfo, views: list[View], image_key: Optional[str], dpi: Optional[int]) -> Sheet:
    vps = [Viewport(id=f"vp_{page.number}_{i + 1}", title=v.title, kind=v.kind, bboxPt=[round(c, 1) for c in v.bbox],
                    scale=_scale_info(v.scale, info.scale_confidence if v.scale is info.scale else 0.9))
           for i, v in enumerate(views)]
    return Sheet(
        page=page.number, sheetNumber=info.sheet_number, title=info.title, discipline=info.discipline,
        type=info.type, source=page.source, sizePt=[page.width, page.height], imageKey=image_key, imageDpi=dpi,
        viewports=vps, counted=info.counted,
    )


def _viewport_of(sheet: Sheet, bbox: list[float]) -> Optional[Viewport]:
    """The drawing an item sits in; None when it is outside every drawing (notes, schedules)."""
    cx, cy = (bbox[0] + bbox[2]) / 2, (bbox[1] + bbox[3]) / 2
    for v in sheet.viewports:
        b = v.bboxPt
        if b[0] <= cx <= b[2] and b[1] <= cy <= b[3]:
            return v
    return None


def _page_text(page: PdfPage, limit: int = 2500) -> str:
    return "\n".join(f"[{l.x0:.0f},{l.top:.0f}] {l.text}" for l in page.lines[:limit])


REFERS_TO_ENLARGED = re.compile(r"\b(REFER TO|SEE)\s+(THE\s+)?ENLARGED\b")


def _main_plans_defer(doc: PdfDoc, sheets: dict[int, Sheet]) -> bool:
    """True when the main plans leave rooms blank and send the reader to the enlarged plans
    ("REFER TO ENLARGED PLAN B2/E-301"); then enlarged plans hold the only count of those rooms."""
    return any(REFERS_TO_ENLARGED.search(l.text.upper()) for s in sheets.values()
               if s.counted and s.type != "enlarged_plan" for l in doc.pages[s.page - 1].lines)


def _items(found: list[Found], infos: dict[int, SheetInfo], sheets: dict[int, Sheet], threshold: float, start: int = 0,
           count_enlarged: bool = False) -> list[Item]:
    items = []
    for i, f in enumerate(found, start=start):
        s = f.symbol
        kind, name = s.kind, s.name
        if kind == "receptacle" and f.tags.get("modifier") in {"GFI", "GFCI"}:
            kind, name = "gfci", f"{name} (GFI)"
        bbox = [round(v, 2) for v in f.bbox_pt]
        vp = _viewport_of(sheets[f.page], bbox)
        excluded = None
        if vp is None:
            excluded = "outside_plan"
            vp = sheets[f.page].viewports[0]
        elif vp.kind == "demo":
            excluded = "demo_plan"
        elif (vp.kind == "enlarged" or infos[f.page].type == "enlarged_plan") and not count_enlarged:
            excluded = "enlarged_plan"
        conf = confidence(f.score, threshold, s.template) if s.method != "text_match" else 0.8
        if f.tags.get("weak"):
            conf = WEAK_CONF  # a weak match counts only when the AI's plan looks saw it too (the votes below)
        method = s.method
        votes = min(int(f.tags.get("votes", "0")), PASSES_TOTAL)
        if f.tags.get("by") == "ai":
            # only the AI saw it: both looks agreeing is likely, one look alone needs a check
            method, conf = "plan_look", 0.8 if votes >= 2 else 0.6
            if f.tags.get("settled"):
                conf = SETTLED  # a fixture in a tagged row, with both looks agreeing on the count
        elif f.tags.get("checked") == "ai_rejected":
            conf = 0.15  # a stray type letter: neither fixture look saw a light beside it
        elif votes:
            # the matcher plus the AI's looks: all three agreeing is near certain, the matcher
            # alone (both looks missed it) needs a check
            conf = {3: max(conf, 0.97), 2: max(conf, 0.88)}.get(votes, min(conf, 0.65))
        if votes:
            f.tags["agreement"] = f"{votes}/{PASSES_TOTAL}"
        if f.tags.get("settled") and s.method == "tag_count" and conf < SETTLED and f.tags.get("by") != "ai" and votes >= 2:
            conf = SETTLED
        items.append(Item(
            id=f"mk_{f.page}_{i}", name=name, kind=kind, category=s.category,
            symbolId=s.id if s.method in ("legend_match", "text_match", "tag_count") else None,
            page=f.page, viewportId=vp.id, sheetType=infos[f.page].type, bboxPt=bbox, rotationDeg=f.rotation, tags=f.tags,
            confidence=conf, score=round(f.score, 4), method=method, excluded=excluded,
        ))
    return items


def _near(a: list[float], b: list[float], gap: float) -> bool:
    return a[0] - gap <= b[2] and b[0] - gap <= a[2] and a[1] - gap <= b[3] and b[1] - gap <= a[3]


DOUBT_CAP = 0.85  # a line whose count rests mostly on one method, or on many rejections, goes to review


def _doubtful(its: list[Item], counted: list[Item]) -> bool:
    """Every item can look sure while the line's count is still shaky: most of it is fixtures or devices only
    the AI saw (no legend match or tag under them), or the checks threw out more finds than they kept, which
    means the symbol is easily confused on this set. Either way the total gets a person's look."""
    if not counted:
        return False
    only_ai = sum(1 for i in counted if i.method == "plan_look")
    # (weak matches no look backed were never counts, so they are not rejections)
    rejected = sum(1 for i in its if not i.excluded and i.confidence < 0.3 and not i.tags.get("weak"))
    # most of it seen by only one of the three counts (a close-up yes does not make up for the other two
    # missing it: on a legend of near-identical variants, each variant "matches" once)
    lone = sum(1 for i in counted if str(i.tags.get("agreement", "")).startswith("1/"))
    # a light type whose count on some sheet neither of the AI's fixture counts backs
    off = any(i.tags.get("off_looks") for i in counted)
    return (only_ai > max(2, len(counted) - only_ai) or rejected > max(2, len(counted))
            or 2 * lone > len(counted) or off)


def _lines(items: list[Item], hints: Optional[dict[str, str]] = None,
           fixtures: Optional[dict[str, FixtureInfo]] = None) -> list[Line]:
    groups: dict[tuple, list[Item]] = defaultdict(list)
    for it in items:
        groups[(it.symbolId, it.name, it.kind, it.category)].append(it)
    out = []
    for (sid, name, kind, cat), its in groups.items():
        counted = [i for i in its if not i.excluded and i.confidence >= 0.3]
        conf = round(sum(i.confidence for i in counted) / len(counted), 2) if counted else 0.0
        if _doubtful(its, counted):
            conf = min(conf, DOUBT_CAP)
        out.append(Line(
            symbolId=sid, name=name, kind=kind, category=cat, aiQty=len(counted),
            pages=sorted({i.page for i in its}),
            confidence=conf,
            excludedQty=sum(1 for i in its if i.excluded),
            commodityHint=(hints or {}).get(sid or ""),
            fixture=(fixtures or {}).get(sid or ""),
        ))
    return sorted(out, key=lambda l: (l.category, l.name))


SEED_NEAR = 0.8   # share of tags that must have a matched light beside them
SEED_MIN_TAGS = 10  # rarer types are left to their tag count; the seed check needs numbers
SEED_MAX = 4.0    # more matches than this many per tag means the seed is something else


def _count_by_seed(types, tag_found: list[Found], plan_pages: list[PdfPage], blocks, dpi: int,
                   threshold: float) -> dict[str, list[Found]]:
    """For each fixture type, cuts out the light drawn beside one of its tags and finds every copy.
    Kept only when most tags have a copy beside them and the count stays believable."""
    from . import match
    from .fixtures import seed_template

    k = dpi / 72.0
    by_type: dict[str, list[Found]] = defaultdict(list)
    for f in tag_found:
        by_type[f.tags["type"]].append(f)
    pages = {p.number: p for p in plan_pages}
    out: dict[str, list[Found]] = {}
    for tag, tags in by_type.items():
        if len(tags) < SEED_MIN_TAGS:
            continue
        tpl = None
        for f in tags[:4]:
            w = next((w for w in pages[f.page].words if (w.x0, w.top, w.x1, w.bottom) == f.bbox_pt), None)
            tpl = seed_template(pages[f.page], w, dpi) if w else None
            if tpl is not None:
                break
        if tpl is None:
            continue
        prepared = match.prepare(tpl)
        hits: list[Found] = []
        near = 0
        for num in sorted({f.page for f in tags}):
            page = pages[num]
            excl = [b.bbox_pt for b in blocks.get(num, [])]
            found = match.nms(match.find(match.PageImage(page.render_gray(dpi)), prepared, tag, max(threshold, 0.8)))
            found = [h for h in found if not any(r[0] <= (h.x0 + h.x1) / 2 / k <= r[2] and r[1] <= (h.y0 + h.y1) / 2 / k <= r[3] for r in excl)]
            centers = [((h.x0 + h.x1) / 2 / k, (h.y0 + h.y1) / 2 / k) for h in found]
            for f in tags:
                if f.page != num:
                    continue
                cx, cy = (f.bbox_pt[0] + f.bbox_pt[2]) / 2, (f.bbox_pt[1] + f.bbox_pt[3]) / 2
                r = 5 * max(f.bbox_pt[3] - f.bbox_pt[1], 4)
                near += any(abs(x - cx) < r and abs(y - cy) < r for x, y in centers)
            sym = tags[0].symbol
            hits += [Found(sym, num, (h.x0 / k, h.y0 / k, h.x1 / k, h.y1 / k), h.rotation, h.score, {"type": tag}) for h in found]
        if near >= SEED_NEAR * len(tags) and len(tags) <= len(hits) <= SEED_MAX * len(tags):
            out[tag] = hits
    return out


FIXTURE_SCHEDULE_TEXT = re.compile(r"(LUMINAIRE|LIGHTING FIXTURE|LIGHT FIXTURE|FIXTURE)S?\s+SCHEDULE")


def _ai_fixture_types(llm: AIProvider, pages: list[PdfPage]) -> list[FixtureType]:
    """The fixture schedule could not be read from the text (scanned, or lettering saved as shapes):
    The AI reads it from the picture of each sheet that mentions one."""
    out: dict[str, FixtureType] = {}
    for page in pages:
        if not any(FIXTURE_SCHEDULE_TEXT.search(l.text.upper()) for l in page.lines):
            continue
        g = page.render_gray(110)
        h, w = g.shape
        for y0 in (0, h // 2):
            for x0 in (0, w // 2):
                piece = g[max(0, y0 - 60):y0 + h // 2 + 60, max(0, x0 - 60):x0 + w // 2 + 60]
                try:
                    for t in llm.read_fixture_types(piece):
                        tag = t["tag"].strip().upper()
                        if re.fullmatch(r"[A-Z]{1,3}-?\d{0,2}[A-Z]{0,3}", tag) and tag not in out:
                            out[tag] = FixtureType(tag, t["description"].strip(), page.number, (0, 0, 0, 0),
                                                   (t.get("manufacturer") or "").strip(), (t.get("model") or "").strip())
                except Exception as e:
                    log.warning("fixture schedule read failed on p%s: %s", page.number, e)
        page.release()
        if len(out) >= 2:
            break
    return list(out.values()) if len(out) >= 2 else []


CANDIDATE_THRESHOLD = 0.64  # weak matches gathered for the close-up check when the AI's looks are on
CANDIDATE_KINDS = ("receptacle", "gfci", "switch", "junction")
WEAK_CONF = 0.25            # below the 0.3 that counts, so a weak match no plan look saw stays out of the totals
CANDIDATES_PER_SHEET = 60   # per symbol: the best weak matches only, so a plain symbol cannot flood the check


def _weak_candidates(pages: list, symbols: dict[str, Symbol], found: list[Found], too_plain: set[str],
                     blocks: dict, dpi: int) -> list[Found]:
    """Outlets and switches drawn over wiring, hatching or furniture score below the match threshold, so
    they were missed (Aldi: 11 of 48 duplex receptacles at the checkout lanes). Here they are gathered at a
    lower score; each starts below the counting line and counts only when the AI's plan looks saw a device
    there too (two or three of the three counts agree)."""
    shapes = [s for s in symbols.values() if s.kind in CANDIDATE_KINDS and not s.text_main and s.id not in too_plain
              and s.method == "legend_match" and s.template.size > 1]
    if not shapes:
        return []
    out: list[Found] = []
    for page in pages:
        have = [f.bbox_pt for f in found if f.page == page.number]
        excl = [b.bbox_pt for b in blocks.get(page.number, [])]
        hits = count_page(page, shapes, dpi, CANDIDATE_THRESHOLD, excl)
        by_sym: dict[str, list[Found]] = defaultdict(list)
        for f in hits:
            cx, cy = (f.bbox_pt[0] + f.bbox_pt[2]) / 2, (f.bbox_pt[1] + f.bbox_pt[3]) / 2
            if any(b[0] - 2 <= cx <= b[2] + 2 and b[1] - 2 <= cy <= b[3] + 2 for b in have):
                continue  # already counted (by this symbol or another)
            by_sym[f.symbol.id].append(f)
        for fs in by_sym.values():
            for f in sorted(fs, key=lambda f: -f.score)[:CANDIDATES_PER_SHEET]:
                f.tags["weak"] = "1"
                out.append(f)
        page.release()
    return out


WEAK_CHECK_PER_SHEET = 20   # per symbol and sheet: the best-scoring weak matches go to the close-up check
WEAK_CHECK_MAX = 600        # weak matches checked per job, on top of VERIFY_MAX, so they never crowd out real matches
WEAK_CONFIRMED = 0.85       # counts, but stays marked for review
REPEAT_PAGES = 3            # the same weak match at the same spot on this many sheets is a title-block mark


def _weak_to_check(items: list[Item], symbols: dict[str, Symbol]) -> list[Item]:
    """Weak matches no plan look backed (outlets drawn under wiring hash marks or furniture, which score
    just below the match line: Aldi's checkout lanes). They get their own close-up check budget, the
    best-scoring first, after the real matches. A mark that repeats at one spot on several sheets is a
    title-block or border mark, not a device, and is left out (the 26-page set confirmed one on every sheet)."""
    weak = [it for it in items if it.tags.get("weak") and it.confidence < 0.3 and not it.excluded
            and it.symbolId in symbols and symbols[it.symbolId].template.size > 1]
    spot = lambda it: (it.symbolId, round((it.bboxPt[0] + it.bboxPt[2]) / 12), round((it.bboxPt[1] + it.bboxPt[3]) / 12))
    pages: dict[tuple, set[int]] = defaultdict(set)
    for it in weak:
        pages[spot(it)].add(it.page)
    weak = [it for it in weak if len(pages[spot(it)]) < REPEAT_PAGES]
    per: dict[tuple, list[Item]] = defaultdict(list)
    for it in sorted(weak, key=lambda it: -it.score):
        if len(per[(it.symbolId, it.page)]) < WEAK_CHECK_PER_SHEET:
            per[(it.symbolId, it.page)].append(it)
    return sorted((it for its in per.values() for it in its), key=lambda it: -it.score)[:WEAK_CHECK_MAX]


def _one_count_per_spot(items: list[Item]) -> int:
    """A weak match confirmed close up where another count already sits (a look-alike symbol's weak match
    on the same outlet, or a device the plan look pointed out) goes back to not counting. Returns how many."""
    counted = [it for it in items if it.confidence >= 0.3 and not it.excluded]
    taken: dict[int, list[Item]] = defaultdict(list)
    for it in counted:
        if not (it.tags.get("weak") and it.confidence == WEAK_CONFIRMED):
            taken[it.page].append(it)
    undone = 0
    for it in sorted((it for it in counted if it.tags.get("weak") and it.confidence == WEAK_CONFIRMED), key=lambda it: -it.score):
        cx, cy = (it.bboxPt[0] + it.bboxPt[2]) / 2, (it.bboxPt[1] + it.bboxPt[3]) / 2
        r = 0.6 * max(it.bboxPt[2] - it.bboxPt[0], it.bboxPt[3] - it.bboxPt[1], 8)
        if any(abs((o.bboxPt[0] + o.bboxPt[2]) / 2 - cx) < r and abs((o.bboxPt[1] + o.bboxPt[3]) / 2 - cy) < r for o in taken[it.page]):
            it.confidence = WEAK_CONF
            it.tags["checked"] = "duplicate"
            undone += 1
        else:
            taken[it.page].append(it)
    return undone


def _second_look(llm: AIProvider, items: list[Item], symbols: dict[str, Symbol], doc: PdfDoc, dpi: int, warnings: list[Warning]) -> None:
    """Close-up check of every count the three-way vote did not settle (matcher and both the AI looks
    agreeing). Each candidate is cut out at high resolution and shown beside its legend symbol: a 'yes'
    confirms it, a 'no' drops it to low confidence (hidden, still restorable in review)."""
    dpi = max(dpi, VERIFY_DPI)
    k = dpi / 72.0
    # weak matches no plan look saw are checked on their own budget (_weak_to_check): on the 26-page set
    # they once used up the checks the real matches needed (350 multi-way switches went unchecked and counted)
    unsure = [it for it in items if it.confidence < SETTLED and it.symbolId in symbols and not it.excluded
              and not (it.tags.get("weak") and it.confidence < 0.3)
              and it.method in ("legend_match", "text_match", "plan_look") and symbols[it.symbolId].template.size > 1]
    unsure = sorted(unsure, key=lambda it: it.confidence)[:VERIFY_MAX]
    weak = _weak_to_check(items, symbols)
    by_sym: dict[str, list[Item]] = defaultdict(list)
    for it in unsure + weak:
        by_sym[it.symbolId].append(it)
    rejected = confirmed = 0
    checks = []  # (symbol, batch, crops): cut out first, then asked all at once
    for sid, its in by_sym.items():
        sym = symbols[sid]
        for b in range(0, len(its), VERIFY_BATCH):
            batch = its[b:b + VERIFY_BATCH]
            crops = []
            for it in batch:
                g = doc.pages[it.page - 1].render_gray(dpi)
                x0, y0, x1, y1 = it.bboxPt
                # a AI-only find is a point the AI named, so give it more room
                pad = (1.2 if it.method == "plan_look" else 0.6) * max(x1 - x0, y1 - y0, 8)
                crops.append(g[int(max(0, (y0 - pad) * k)):int((y1 + pad) * k), int(max(0, (x0 - pad) * k)):int((x1 + pad) * k)])
            checks.append((sym, batch, crops))

    def ask(c):
        sym, batch, crops = c
        try:
            return llm.verify_matches(sym.template, sym.name, crops)
        except (LlmError, Exception) as e:  # a failed second look never fails the job
            log.warning("second look failed: %s", e)
            return None

    with ThreadPoolExecutor(LOOK_WORKERS) as ex:
        results = list(ex.map(ask, checks))
    if any(r is None for r in results):
        warnings.append(Warning(code="SECOND_LOOK_FAILED", message="The AI could not double-check some unsure matches. They are left for manual review."))
    for (sym, batch, _), same in zip(checks, results):
        if same is None:
            continue
        for it, ok in zip(batch, same):
            if ok is None:
                continue
            if ok and it.tags.get("weak") and it.confidence < 0.3:
                # a weak match no plan look backed, confirmed close up: it counts, and keeps a review mark
                it.confidence = WEAK_CONFIRMED
                it.tags["checked"] = "ai"
                confirmed += 1
            elif ok:
                it.confidence = max(it.confidence, SETTLED)
                it.tags["checked"] = "ai"
                confirmed += 1
            else:
                it.confidence = min(it.confidence, 0.15)
                it.tags["checked"] = "ai_rejected"
                if not it.tags.get("weak"):
                    rejected += 1
    confirmed -= _one_count_per_spot(items)
    if confirmed or rejected:
        warnings.append(Warning(code="SECOND_LOOK", message=f"The AI checked {confirmed + rejected} counts the three looks did not agree on, close up beside the legend symbol: {confirmed} confirmed, {rejected} rejected. Rejected ones are hidden by default and can be restored in review."))
    if len(unsure) == VERIFY_MAX:
        warnings.append(Warning(code="SECOND_LOOK_CAPPED", message=f"Only the {VERIFY_MAX} least certain counts were checked close up. The rest keep their review marks."))


EXIT_TEXT = re.compile(r"\bEXIT\b")


def _fixture_kind(t: FixtureType) -> str:
    """Exit signs are priced apart from light fixtures."""
    return "exit" if EXIT_TEXT.search(t.description.upper()) else "troffer"


def _usage(llm) -> tuple[int, int, int]:
    if not llm:
        return 0, 0, 0
    if hasattr(llm, "usage"):
        return llm.usage()
    return getattr(llm, "calls", 0), 0, 0


def _stats(t0: float, pages: int, use0: tuple[int, int, int], llm) -> Stats:
    """This job's share of the AI use (one the AI client serves every job the worker runs)."""
    c, i, o = (a - b for a, b in zip(_usage(llm), use0))
    return Stats(ms=int((time.monotonic() - t0) * 1000), pages=pages, llmCalls=c, llmInputTokens=i, llmOutputTokens=o)


def analyze(data: bytes, job_id: str, takeoff_id: str, storage: Storage, llm: Optional[AIProvider], *,
            match_dpi: int = 120, render_dpi: int = 150, threshold: float = 0.78,
            look: bool = True, progress: Progress = lambda s, p: None) -> AnalyzeResult:
    t0 = time.monotonic()
    if llm is not None and hasattr(llm, "for_job"):
        llm = llm.for_job()  # this job's own usage and cost cap
    use0 = _usage(llm)
    prefix = f"results/{takeoff_id}/{job_id}"
    warnings: list[Warning] = []
    progress("preflight", 2)
    doc = open_pdf(data)
    try:
        n = len(doc.pages)
        if n == 0:
            raise JobError("PDF_EMPTY", "The PDF has no pages.", "preflight")
        if doc.oversize:
            pg = ", ".join(str(x) for x in doc.oversize[:5])
            raise JobError("PAGE_TOO_LARGE", f"Page {pg} of this PDF is larger than 60 x 144 inches, too large to read. Export the drawings at their real sheet size and upload again.", "preflight")

        # 1. Sheet index and page images for the review screen
        infos: dict[int, SheetInfo] = {}
        sheets: list[Sheet] = []
        sheet_views: dict[int, list[View]] = {}
        for i, (page, info, views, png) in enumerate(_read_sheets(data, doc, render_dpi)):
            infos[page.number] = info
            warnings += [Warning(code=c, page=page.number, message=m) for c, m in info.warnings]
            if page.skimmed:
                pass  # another trade's sheet: only looked over, never counted
            elif page.source == "raster" and page.readable:
                warnings.append(Warning(code="SCANNED_SHEET_OCR", page=page.number, message="Scanned sheet: its lettering was read by text recognition and symbols matched on the scan. Check counts here more closely."))
            elif page.source == "raster":
                warnings.append(Warning(code="SCANNED_SHEET", page=page.number, message="Scanned sheet with no text layer. The legend can't be read automatically here; click one example of a symbol to count it."))
            elif page.source == "no_text" and page.readable:
                warnings.append(Warning(code="TEXT_READ_BY_OCR", page=page.number, message="This sheet's lettering was saved as drawn shapes, so it was read by text recognition. Check the sheet title, scale and legend names."))
            elif page.source == "no_text":
                warnings.append(Warning(code="TEXT_AS_SHAPES", page=page.number, message="This sheet's lettering was saved as drawn shapes, not text, so its title, scale and legend can't be read yet. Click one example of a symbol to count it."))
            key = f"{prefix}/pages/p{page.number}.png" if png is not None else None
            if key:
                storage.put_bytes(key, png, "image/png")
            sheet_views[page.number] = views
            sheets.append(_sheet_model(page, info, sheet_views[page.number], key, render_dpi if key else None))
            _ = page.readable
            page.release()
            progress("sheets", 2 + int(28 * (i + 1) / n))
        sheets.sort(key=lambda s_: s_.page)  # sheets arrive as they finish
        warnings.sort(key=lambda w: w.page or 0)
        by_page = {s.page: s for s in sheets}

        # Panel schedules only need their sheet's text: The AI reads them while the counting runs.
        sched_pages = [p for p in doc.pages if infos[p.number].type == "panel_schedule" and not p.skimmed]
        texts = [(page.number, _page_text(page)) for page in (sched_pages if llm else []) if page.source != "raster"]

        def read_sched(job):
            num, text = job
            try:
                return num, llm.read_panel_schedules(text), None
            except Exception as e:
                return num, None, e

        sched_pool = ThreadPoolExecutor(max(1, min(LOOK_WORKERS, len(texts))))
        sched_futs = [sched_pool.submit(read_sched, t) for t in texts]

        # Only electrical sheets are read for legends and counted, when the set has any.
        has_electrical = any(i.discipline in ELECTRICAL for i in infos.values())
        def is_elec(p: PdfPage) -> bool:
            return not has_electrical or infos[p.number].discipline in ELECTRICAL
        for s_ in sheets:
            s_.counted = s_.counted and is_elec(doc.pages[s_.page - 1]) and doc.pages[s_.page - 1].readable

        match_dpi = _match_dpi_for(doc.pages, match_dpi)

        # 2. Legends, from every page (some sets have a legend sheet, some a legend per sheet)
        blocks: dict[int, list[LegendBlock]] = {}
        rows = []
        seen: set[str] = set()
        for page in doc.pages:
            if not page.readable or not is_elec(page):
                continue
            found = find_legends(page, page.render_gray(match_dpi), match_dpi)
            blocks[page.number] = found
            for b in found:
                for r in b.rows:
                    norm = re.sub(r"\W+", " ", r.text.upper()).strip()
                    if r.text.lstrip().startswith((":", "=", "-")):
                        continue  # an abbreviation key (": Panel Amp Rating"), not a symbol
                    if norm and norm not in seen:
                        seen.add(norm)
                        rows.append(r)
            page.release()
        progress("legend", 35)

        # No legend anywhere: The AI builds one from the plans themselves
        auto_built = False
        if not rows and llm and look:
            try:
                plans = [doc.pages[s_.page - 1] for s_ in sheets if s_.counted]
                rows = build_legend(llm, plans, by_page, match_dpi)
                auto_built = bool(rows)
            except Exception as e:
                log.warning("legend building failed: %s", e)
            if auto_built:
                warnings.append(Warning(code="AUTO_LEGEND", message=f"This set has no symbol legend, so the AI built one from the plans ({len(rows)} symbols). Check the symbol names in the legend; rename or remove any that are wrong."))

        # A legend with no outlets or switches in it (only a fixture schedule, or equipment): The AI
        # adds the devices it sees on the plans, so they are not left uncounted
        if rows and llm and look and not auto_built and not any(
                (kind_for(r.text) or ("",))[0] in DEVICE_KINDS for r in rows if not r.schedule):
            try:
                plans = [doc.pages[s_.page - 1] for s_ in sheets if s_.counted]
                extra = [r for r in build_legend(llm, plans, by_page, match_dpi)
                         if (kind_for(r.text) or ("",))[0] in DEVICE_KINDS]
                if extra:
                    rows = rows + extra
                    warnings.append(Warning(code="AUTO_LEGEND_DEVICES", message=f"The legend lists no outlets or switches, so the AI added the devices it found on the plans ({len(extra)} symbols). Check their names in the legend."))
            except Exception as e:
                log.warning("legend completion failed: %s", e)
        mapped = [(("exit" if re.search(r"\bEXIT\b", r.text.upper()) else "troffer"), "Devices") if r.schedule
                  else kind_for(r.text) for r in rows]
        hints: dict[int, dict] = {}
        if llm and rows:
            try:
                for h in llm.map_legend([r.text for r in rows]):
                    hints[h["index"]] = h
            except Exception as e:
                log.warning("legend mapping failed: %s", e)
                warnings.append(Warning(code="LEGEND_LLM_FAILED", message="The AI could not read the legend descriptions. Item types come from keyword rules only."))
        legend: list[LegendSymbol] = []
        symbols: dict[str, Symbol] = {}
        for i, (r, m) in enumerate(zip(rows, mapped)):
            sid = f"sym_{i + 1}"
            h = hints.get(i)
            if m:
                kind, cat, by = m[0], m[1], "rules"
            elif h:
                kind, cat, by = h["kind"], h["category"], "llm"
            else:
                kind, cat, by = "other", "Other", "none"
            key = f"{prefix}/legend/{sid}.png"
            storage.put_bytes(key, _png(r.template), "image/png")
            legend.append(LegendSymbol(symbolId=sid, page=r.page, bboxPt=[round(v, 2) for v in r.bbox_pt], text=r.text,
                                       kind=kind, category=cat, commodityHint=(h or {}).get("commodityHint"), mappedBy=by, imageKey=key))
            if kind not in ("other",) + LINEAR_KINDS or (kind == "other" and by == "rules" and cat == "Devices"):
                sym = Symbol(sid, r.text, kind, cat, r.template, r.words_inside, from_schedule=r.schedule)
                if r.text_only:
                    page = doc.pages[r.page - 1]
                    ws = [w for w in page.words if r.bbox_pt[0] <= (w.x0 + w.x1) / 2 <= r.bbox_pt[2] and r.bbox_pt[1] <= (w.top + w.bottom) / 2 <= r.bbox_pt[3]]
                    sym.text_main, sym.text_small = text_symbol(ws)
                    sym.method = "text_match"
                symbols[sid] = sym
        if not legend and not auto_built:
            warnings.append(Warning(code="NO_LEGEND", message="No symbol legend was found. Click one example of each symbol to count it."))
        progress("legend", 40)

        # 3. Count on plan sheets
        found: list[Found] = []
        plan_pages = [doc.pages[s_.page - 1] for s_ in sheets if s_.counted]
        too_plain: set[str] = set()
        sym_list = list(symbols.values())
        jobs = [(page, [b.bbox_pt for b in blocks.get(page.number, [])]) for page in plan_pages]
        for j, (page, hits) in enumerate(_count_pages(data, jobs, sym_list, match_dpi, threshold)):
            per = defaultdict(int)
            for f in hits:
                per[f.symbol.id] += 1
            noisy = {sid for sid, c in per.items() if c > MAX_PER_SHEET}
            too_plain |= noisy
            found += [f for f in hits if f.symbol.id not in noisy]
            page.release()
            progress("counting", 40 + int(40 * (j + 1) / max(1, len(plan_pages))))
        # A symbol written as text in the legend ($, S3) may be drawn as linework on the plans:
        # when the text finds none anywhere, look for its shape instead.
        text_syms = [s for s in symbols.values() if s.text_main]
        # (only the "$" switch glyph: other text rows are notes and abbreviations as often as symbols)
        missing = [s for s in text_syms if "$" in (s.text_main or "") and not any(f.symbol.id == s.id for f in found)]
        if missing:
            shapes = [replace(s, text_main=None, text_small=frozenset(), method="legend_match") for s in missing if s.template.size > 1]
            by_shape = {s.id: s for s in shapes}
            for page in plan_pages:
                excl = [b.bbox_pt for b in blocks.get(page.number, [])]
                hits = [f for f in count_page(page, shapes, match_dpi, threshold, excl) if f.symbol.id not in too_plain]
                found += [Found(symbols[f.symbol.id], f.page, f.bbox_pt, f.rotation, f.score, f.tags) for f in hits if f.symbol.id in by_shape]
                page.release()
            for s in missing:
                s.method = "legend_match"  # counted (and second-looked) as a shape from here on
        if llm and look:
            found += _weak_candidates(plan_pages, symbols, found, too_plain, blocks, match_dpi)
        for sid in sorted(too_plain):
            warnings.append(Warning(code="SYMBOL_TOO_PLAIN", message=f"The legend symbol for \"{symbols[sid].name[:60]}\" matched too many places to be a real count, so it was skipped. Click one example on the plan to count it."))

        # Light fixtures by type tag, from the fixture schedule
        types = schedule_types([p for p in doc.pages if is_elec(p)])
        # text recognition drops lone letters (types A, B, C), so a schedule it read is read again by the AI
        if llm and look and (not types or any(doc.pages[t.page - 1].ocr_used for t in types)):
            read = {t.tag: t for t in types}  # (keeps the schedule cell, which is never counted)
            types = [read.get(t.tag, t) for t in _ai_fixture_types(llm, [p for p in doc.pages if is_elec(p)])]
            types += [t for tag, t in read.items() if tag not in {x.tag for x in types}]
        from_schedule = bool(types)
        if not types:
            types = plan_types(plan_pages, doc.pages)
        tag_sym = {t.tag: Symbol(f"fix_{t.tag}", f"Light fixture type {t.tag}" + (f": {t.description[:60]}" if t.description else ""),
                                 _fixture_kind(t), "Devices", np.zeros((1, 1), np.uint8), method="tag_count") for t in types}
        tag_found: list[Found] = []
        # a lone letter (A, B) also turns up in panel names, grid marks and notes: count lettered
        # types only on the lighting plans (or the plan sheet that carries the fixture schedule)
        plan_nums = {p.number for p in plan_pages}
        letter_pages = {t.page for t in types if len(t.tag) == 1 and t.page in plan_nums} or \
            {p.number for p in plan_pages if infos[p.number].type == "lighting_plan"} or plan_nums
        for page in plan_pages:
            excl = [b.bbox_pt for b in blocks.get(page.number, [])]
            excl = excl + [t.at for t in types if t.page == page.number]
            for t in types:
                if len(t.tag) == 1 and page.number not in letter_pages:
                    continue
                for w in find_tags(page, t.tag, excl):
                    if len(t.tag) == 1 and w.x0 > 0.85 * page.width:
                        continue  # a letter in the title block (address, firm name)
                    tag_found.append(Found(tag_sym[t.tag], page.number, (w.x0, w.top, w.x1, w.bottom), 0, 0.85, {"type": t.tag}))
        seeded = _count_by_seed(types, tag_found, plan_pages, blocks, match_dpi, threshold)
        if seeded:
            done = set(seeded)
            tag_found = [f for f in tag_found if f.tags["type"] not in done] + [f for fs in seeded.values() for f in fs]
            warnings.append(Warning(code="FIXTURES_BY_SHAPE", message=f"One tag often labels a row of lights, so these types were counted by the light drawn next to their tags: {', '.join(sorted(done))}. Check rows of lights of these types."))
        progress("counting", 85)
        # The AI's fixture look: lights counted by tag, checked against the AI counting the fixtures
        ocr_plans = frozenset(p.number for p in plan_pages if p.ocr_used) if from_schedule else frozenset()
        if llm and look and (tag_found or ocr_plans) and plan_pages:
            try:
                tag_found, fl = _fixture_look(llm, [p for p in plan_pages if p.number in {f.page for f in tag_found} | ocr_plans],
                                              by_page, types, tag_sym, tag_found, untagged=ocr_plans)
                if fl["pages"]:
                    warnings.append(Warning(code="FIXTURE_LOOK", message=f"The AI counted the light fixtures on {fl['pages']} lighting plan sheet(s) twice and checked them against the type tags: {fl['settled']} type counts settled, {fl['added']} fixtures added (rows that share one tag), {fl['dropped']} stray tags dropped."))
            except Exception as e:
                log.warning("fixture look failed: %s", e)
                warnings.append(Warning(code="FIXTURE_LOOK_FAILED", message="The AI could not count the light fixtures. Light counts are from type tags only."))
        # The AI's plan look: every device and light counted three ways
        if llm and look and plan_pages:
            progress("checking", 82)
            try:
                added, seen, looked = _plan_look(llm, plan_pages, by_page, [s for s in symbols.values() if s.id not in too_plain], found + tag_found, match_dpi)
                found += added
                if looked:
                    warnings.append(Warning(code="PLAN_LOOK", message=f"The AI read {looked} plan sheet(s) twice, piece by piece. Each outlet, switch, junction box and light was counted three ways (shape matcher or type tag, and two AI looks): The AI confirmed {seen} of them and added {len(added)} only it saw. Devices where the three counts disagree are marked for review."))
            except Exception as e:
                log.warning("plan look failed: %s", e)
                warnings.append(Warning(code="PLAN_LOOK_FAILED", message="The AI could not read the plans for missed devices. Counts are from the shape matcher only."))

        count_enlarged = _main_plans_defer(doc, by_page)
        if count_enlarged:
            warnings.append(Warning(code="ENLARGED_PLANS_COUNTED", message="The main plans send you to enlarged plans for some rooms, so enlarged plans are counted. Check that no room is drawn with devices on both."))
        items = _items(found + tag_found, infos, by_page, threshold, count_enlarged=count_enlarged)
        if tag_found:
            for it in items:
                if it.method in ("legend_match", "text_match") and it.kind == "troffer" and re.search(r"FIXTURE (TYPE|TAG)|LUMINAIRE", it.name.upper()) and not it.excluded:
                    it.excluded = "counted_by_tag"
            # a legend or fixture schedule row of a type that is counted by its tags (same fixture
            # description): every drawing of it is already counted through the tags
            def words(t: str) -> set[str]:
                return {w for w in re.findall(r"[A-Z0-9]{3,}", t.upper())}
            typed = [words(t.description) for t in types if t.description]
            for it in items:
                sym = symbols.get(it.symbolId or "")
                if sym and (sym.from_schedule or sym.kind in ("troffer", "exit")) and not it.excluded:
                    w = words(sym.name)
                    if w and any(len(w & d) >= max(2, 0.6 * len(w)) or w <= d for d in typed if d):
                        it.excluded = "counted_by_tag"
            # The AI's own legend (the set has none) names lights by their look; with a fixture schedule
            # every light is already counted through its type tag
            if auto_built and from_schedule:
                for it in items:
                    if it.kind in ("troffer", "exit") and it.method != "tag_count" and not (it.symbolId or "").startswith("fix_") and not it.excluded:
                        it.excluded = "counted_by_tag"
            # a fixture found by its drawing (from the schedule or the legend) and also by the tag
            # written beside it counts once
            tagged = [it for it in items if it.method == "tag_count" and not it.excluded]
            for it in items:
                sym = symbols.get(it.symbolId or "")
                if sym and (sym.from_schedule or sym.kind in ("troffer", "exit")) and not it.excluded and any(t.page == it.page and _near(t.bboxPt, it.bboxPt, 30) for t in tagged):
                    it.excluded = "counted_by_tag"
            warnings.append(Warning(code="FIXTURES_BY_TAG", message=f"Light fixtures were counted by their type tags ({', '.join(t.tag for t in types)}) {'from the fixture schedule' if from_schedule else 'written on the plans (the fixture schedule could not be read)'}. Each tag on the plan counts as one fixture; check tags that label a group of fixtures."))
        for it in items:
            if it.method == "tag_count" and "agreement" not in it.tags:
                it.confidence = 0.75
        if any(i.excluded == "demo_plan" for i in items):
            warnings.append(Warning(code="DEMO_PLAN_EXCLUDED", message="Items on demolition plans are listed but not added to totals."))
        if any(i.excluded == "outside_plan" for i in items):
            warnings.append(Warning(code="OUTSIDE_PLAN_EXCLUDED", message="Matches in notes, schedules and title blocks (outside every drawing) are listed but not added to totals."))
        if any(i.excluded == "enlarged_plan" for i in items):
            warnings.append(Warning(code="ENLARGED_PLAN_EXCLUDED", message="Items on enlarged plans are listed but not added to totals, since those rooms also appear on the main plans."))

        # 4. Second look at unsure matches
        if llm and items:
            progress("checking", 87)
            _second_look(llm, items, symbols, doc, match_dpi, warnings)

        # 5. Panel schedules (read in the background since the sheets were read)
        schedules: list[PanelSchedule] = []
        if sched_pages and not llm:
            warnings.append(Warning(code="PANEL_SCHEDULES_SKIPPED", message="Panel schedules were not read on this takeoff."))
        sched_answers = [f.result() for f in sched_futs]
        sched_pool.shutdown()
        for num, panels, err in sched_answers:
            if err is not None:
                log.warning("panel schedule read failed on page %s: %s", num, err)
                warnings.append(Warning(code="PANEL_SCHEDULE_FAILED", page=num, message="Could not read the panel schedule on this sheet."))
                continue
            for p in panels:
                schedules.append(PanelSchedule(panel=p["panel"], page=num, voltage=p.get("voltage"),
                                               circuits=[PanelCircuit(**c) for c in p["circuits"]]))
        progress("finishing", 97)
        if getattr(llm, "unavailable", None):
            why = "is out of credit" if llm.unavailable == "credit" else "key was refused"
            warnings.insert(0, Warning(code="AI_UNAVAILABLE", message=f"The AI checks did not run on this takeoff (the AI account {why}). The counts are complete, but more lines are marked for review than usual."))
        if getattr(llm, "capped", False):
            warnings.insert(0, Warning(code="AI_COST_CAP", message=f"This drawing set reached the ${llm.cap_usd:.0f} AI cost limit for one takeoff, so the AI's later checks were skipped. The counts are complete, but more lines are marked for review than usual."))

        return AnalyzeResult(
            jobId=job_id, takeoffId=takeoff_id, modelVersion=MODEL_VERSION, createdAt=_now(),
            sheets=sheets, legend=legend, items=items, panelSchedules=schedules, lines=_lines(items, {**{f"fix_{t.tag}": t.description[:120] for t in types if t.description},
                                **{l.symbolId: l.commodityHint for l in legend if l.commodityHint}},
                                {f"fix_{t.tag}": FixtureInfo(tag=t.tag, description=t.description[:120], manufacturer=t.manufacturer[:60] or None,
                                                             model=t.model[:80] or None, page=t.page or None) for t in types}), warnings=warnings,
            stats=_stats(t0, n, use0, llm),
        )
    finally:
        doc.close()


def find_similar(data: bytes, job_id: str, takeoff_id: str, storage: Storage, *, page: int, bbox_pt: list[float],
                 name: str = "Selected symbol", kind: str = "other", pages: Optional[list[int]] = None,
                 match_dpi: int = 120, threshold: float = 0.78, progress: Progress = lambda s, p: None) -> FindSimilarResult:
    """Finds every symbol that looks like the one the estimator boxed on `page`."""
    t0 = time.monotonic()
    warnings: list[Warning] = []
    doc = open_pdf(data)
    try:
        if not 1 <= page <= len(doc.pages):
            raise JobError("BAD_PAGE", f"Page {page} does not exist in this PDF.", "input")
        src = doc.pages[page - 1]
        k = match_dpi / 72.0
        g = src.render_gray(match_dpi)
        x0, y0, x1, y1 = bbox_pt
        px = [int(max(0, min(x0, x1) * k)), int(max(0, min(y0, y1) * k)), int(min(g.shape[1], max(x0, x1) * k)), int(min(g.shape[0], max(y0, y1) * k))]
        crop = g[px[1]:px[3], px[0]:px[2]]
        box = ink_bbox(crop, min_pixels=8)
        if box is None:
            raise JobError("EMPTY_SELECTION", "The selected area is blank. Draw the box around one symbol.", "input")
        bx0, by0, bx1, by1 = box
        tpl = g[px[1] + by0:px[1] + by1, px[0] + bx0:px[0] + bx1].copy()
        if min(tpl.shape) < 6:
            raise JobError("SELECTION_TOO_SMALL", "The selected symbol is too small to match. Zoom in and draw the box around the whole symbol.", "input")
        tight = [(px[0] + bx0) / k, (px[1] + by0) / k, (px[0] + bx1) / k, (px[1] + by1) / k]
        cat = kind_for(name)[1] if kind_for(name) else CATEGORY_FOR_KIND.get(kind, "Devices" if kind != "other" else "Other")
        words_inside = {w.text.upper() for w in src.words if tight[0] <= (w.x0 + w.x1) / 2 <= tight[2] and tight[1] <= (w.top + w.bottom) / 2 <= tight[3]}
        sym = Symbol("example", name, kind, cat, tpl, words_inside, method="example_match")
        ex_key = f"results/{takeoff_id}/{job_id}/example.png"
        storage.put_bytes(ex_key, _png(tpl), "image/png")

        infos = {p.number: read_sheet(p) for p in doc.pages}
        by_page = {p.number: _sheet_model(p, infos[p.number], find_views(p, infos[p.number]), None, None) for p in doc.pages}
        targets = [doc.pages[n - 1] for n in (pages or [p.number for p in doc.pages if infos[p.number].counted or p.number == page])
                   if 1 <= n <= len(doc.pages)]
        found: list[Found] = []
        for j, pg in enumerate(targets):
            excl = [] if pg.source == "raster" else [b.bbox_pt for b in find_legends(pg, pg.render_gray(match_dpi), match_dpi)]
            found += count_page(pg, [sym], match_dpi, threshold, excl)
            progress("counting", int(95 * (j + 1) / len(targets)))
        items = _items(found, infos, by_page, threshold)
        if len(items) <= 1:
            warnings.append(Warning(code="FEW_MATCHES", message="Only the selected symbol was found. If there should be more, draw the box tighter around just the symbol."))
        return FindSimilarResult(
            jobId=job_id, takeoffId=takeoff_id, modelVersion=MODEL_VERSION, createdAt=_now(),
            example=Example(page=page, bboxPt=[round(v, 2) for v in tight], imageKey=ex_key),
            items=items, lines=_lines(items), warnings=warnings,
            stats=Stats(ms=int((time.monotonic() - t0) * 1000), pages=len(doc.pages)),
        )
    finally:
        doc.close()
