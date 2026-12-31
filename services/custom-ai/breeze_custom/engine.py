"""The custom takeoff engine: legend in, counted marks out. Runs entirely on this machine.

analyze()       whole plan set -> AnalyzeResult (same shape as services/ai, so Node can load either)
find_similar()  one example box -> every copy of it (click-one-find-all)
measure()       clicked points -> length in feet, snapped to drawn lines
"""
from __future__ import annotations

import math
import re
import time
from dataclasses import dataclass, replace
from datetime import datetime, timezone
from typing import Callable, Optional

import numpy as np

from . import schema as S
from . import kinds, ocr
from .schedule import is_lighting_sheet, find_tags, read_schedules
from .builtin import find_standard
from .detect import Mark, Template, demo_views, find_marks, make_template, title_block_edge
from .legend import LegendBlock, read_legends
from .pdfdoc import PdfDoc, PdfPage
from .sheets import ELECTRICAL, SheetInfo, read_sheet

RUN_KINDS = {"conduit", "wire", "groundwire"}
REFERS_TO_ENLARGED = re.compile(r"\b(SEE|REFER\s+TO|REF\.?)\s+(THE\s+)?ENLARGED\b")
SENSOR = re.compile(r"OCCUPANCY|VACANCY|\bSENSOR\b|PHOTOCELL")
MODEL_VERSION = "breeze-custom-0.1.0"
Progress = Callable[[str, int], None]


@dataclass
class Options:
    dpi: int = 100  # matching resolution; symbols ~20 pt across become ~28 px
    threshold: float = 0.72
    min_coverage: float = 0.8
    retry_scales: tuple[float, ...] = (0.8, 1.25, 0.67, 1.5)  # tried for legend symbols that match nothing


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _noop(stage: str, pct: int) -> None:
    pass


def _sheet_model(info: SheetInfo, page: PdfPage) -> S.Sheet:
    sc = info.scale
    scale = S.ScaleInfo(text=sc.text if sc else None, ftPerPt=sc.ft_per_pt if sc else None,
                        nts=bool(sc and sc.nts), method="sheet_text" if sc else "none",
                        confidence=info.scale_confidence)
    return S.Sheet(page=page.number, sheetNumber=info.sheet_number, title=info.title, discipline=info.discipline,
                   type=info.type, source=page.source, sizePt=[page.width, page.height],
                   viewports=[S.Viewport(id=f"vp_{page.number}", bboxPt=[0, 0, page.width, page.height], scale=scale)],
                   counted=False)


def _item(m: Mark, idx: int, sheet_type: str, method: str) -> S.Item:
    t = m.template
    return S.Item(id=f"mk_{idx:05d}", name=t.name, kind=t.kind, category=t.category, symbolId=t.id, page=m.page,
                  viewportId=f"vp_{m.page}", sheetType=sheet_type, bboxPt=list(m.bbox_pt), rotationDeg=m.rotation,
                  tags=m.tags, confidence=m.confidence, score=m.score, method=method)


def roll_up(items: list[S.Item]) -> list[S.Line]:
    groups: dict[str, list[S.Item]] = {}
    for it in items:
        groups.setdefault(it.symbolId or it.name, []).append(it)
    lines = []
    for sid, its in groups.items():
        counted = [i for i in its if i.sheetType != "enlarged_plan"]
        f = its[0]
        lines.append(S.Line(symbolId=f.symbolId, name=f.name, kind=f.kind, category=f.category, unit=f.unit,
                            aiQty=len(counted), pages=sorted({i.page for i in its}),
                            confidence=round(sum(i.confidence for i in its) / len(its), 3),
                            excludedQty=len(its) - len(counted)))
    lines.sort(key=lambda l: (l.category, l.name))
    return lines


class Engine:
    def __init__(self, pdf: bytes, options: Optional[Options] = None):
        self.opts = options or Options()
        self.doc = PdfDoc(pdf)
        self._grays: dict[int, np.ndarray] = {}

    def close(self) -> None:
        self.doc.close()

    def gray(self, page: PdfPage) -> np.ndarray:
        return page.render_gray(self.opts.dpi)

    # ----------------------------------------------------------------------------------------- analyze
    def analyze(self, job_id: str = "local", takeoff_id: str = "local", progress: Progress = _noop) -> S.AnalyzeResult:
        t0 = time.time()
        o = self.opts
        pages = self.doc.pages
        warnings: list[S.Warning] = []

        progress("reading sheets", 3)
        infos = [read_sheet(p) for p in pages]
        # Some sets draw their lettering as strokes with no text behind it, so the sheet number can't be read and
        # the electrical sheets go unrecognised. Read the title block with the on-server OCR and try again.
        for k, (p, i) in enumerate(zip(pages, infos)):
            if i.sheet_number is None and p.source != "raster" and ocr.available():
                if ocr.add_words(p, (0.8 * p.width, 0.5 * p.height, p.width, p.height)):
                    infos[k] = read_sheet(p)
        # Enlarged plans usually repeat part of a floor plan, so their marks aren't counted. But when a floor plan
        # says "REFER TO ENLARGED PLAN" for an area, the devices there are drawn only on the enlarged plan: count it.
        enlarged = [i for i in infos if i.type == "enlarged_plan"]
        if enlarged and any(i.type != "enlarged_plan" and i.discipline in ELECTRICAL and
                            any(REFERS_TO_ENLARGED.search(l.text.upper()) for l in p.lines)
                            for p, i in zip(pages, infos)):
            for i in enlarged:
                i.type = "plan"
                warnings.append(S.Warning(code="ENLARGED_PLAN_COUNTED", page=i.page,
                                          message=f"Sheet {i.sheet_number or i.page} is an enlarged plan that the floor plans refer to, so its symbols are counted. Check that they aren't also drawn on the floor plan."))
        sheets = [_sheet_model(i, p) for i, p in zip(infos, pages)]
        for i in infos:
            warnings += [S.Warning(code=c, page=i.page, message=m) for c, m in i.warnings]

        # In a full set (architectural, mechanical, plumbing...), only the electrical sheets count. Sets whose
        # sheet numbers can't be read are all treated as candidates.
        has_elec = any(i.discipline in ELECTRICAL for i in infos)

        raster_pages = {p.number for p in pages if p.source == "raster"}

        def is_elec(i: SheetInfo) -> bool:
            if i.discipline in ELECTRICAL:
                return True
            # A scanned page has no text to tell its discipline: keep it in play.
            return not i.discipline and (not has_elec or i.page in raster_pages)

        progress("reading legend", 10)
        blocks: list[LegendBlock] = []
        for p, info in zip(pages, infos):
            if p.source == "raster" or not is_elec(info):
                continue
            # Small sheets carry tiny legend symbols: read them with more detail.
            ldpi = int(min(300, max(o.dpi, o.dpi * 2592 / max(p.width, p.height))))
            blocks += read_legends(p, p.render_gray(ldpi), ldpi)

        # Light fixture schedules: read now so their tables are kept out of the symbol search too.
        schedules = [sc for p, info in zip(pages, infos) if p.source != "raster" and is_elec(info) for sc in read_schedules(p)]

        def table_areas(page_no: int) -> list[tuple[float, float, float, float]]:
            """Legend and schedule tables on a sheet, a little wider than read so their own symbols never count."""
            out = []
            for b in blocks:
                if b.page == page_no:
                    x0, y0, x1, y1 = b.bbox_pt
                    out.append((x0 - 40, y0 - 10, x1 + 10, y1 + 10))
            out += [sc.bbox_pt for sc in schedules if sc.page == page_no]
            return out

        # Match at a resolution that makes a typical legend symbol about 26 px across: small sheets with tiny
        # symbols get more detail, big sheets don't waste time.
        sizes = sorted(max(r.symbol_bbox_pt[2] - r.symbol_bbox_pt[0], r.symbol_bbox_pt[3] - r.symbol_bbox_pt[1])
                       for b in blocks for r in b.rows)
        if sizes:
            med = sizes[len(sizes) // 2]
            big = max(max(p.width, p.height) for p in pages)
            dpi = int(max(o.dpi, min(300, 26 * 72 / max(med, 1.0), 7000 * 72 / big)))
            if dpi != o.dpi:
                o = self.opts = replace(o, dpi=dpi)

        templates: list[Template] = []
        legend: list[S.LegendSymbol] = []
        seen: set[str] = set()
        for b in blocks:
            for r in b.rows:
                key = r.text.upper()
                if key in seen:
                    continue
                seen.add(key)
                sid = f"sym_{len(legend) + 1:03d}"
                page = pages[r.page - 1]
                t = make_template(sid, r.text, r.kind, r.category, page, self.gray(page), o.dpi, r.symbol_bbox_pt)
                if t is None:
                    continue
                # Conduit and wiring symbols describe runs (rise, drop, cap, home run), not devices to count, and
                # their small marks match all over a plan.
                # A symbol only a line thick is a line style (a wiring or conduit type), not a device.
                bx = r.symbol_bbox_pt
                if r.kind not in RUN_KINDS and min(bx[2] - bx[0], bx[3] - bx[1]) >= 3:
                    templates.append(t)
                legend.append(S.LegendSymbol(symbolId=sid, page=r.page, bboxPt=list(r.symbol_bbox_pt), text=r.text,
                                             kind=r.kind, category=r.category, mappedBy="rules" if r.mapped else "none"))
                if not r.mapped:
                    warnings.append(S.Warning(code="LEGEND_UNMAPPED", page=r.page,
                                              message=f'Legend entry "{r.text}" did not match a known item type; counted as Other.'))
        if not templates:
            warnings.append(S.Warning(code="NO_LEGEND", message="No symbol legend found. Use click-one-find-all on an example of each symbol."))

        counted = [(p, i, s) for p, i, s in zip(pages, infos, sheets) if i.counted and i.type != "legend" and is_elec(i)]
        items: list[S.Item] = []
        marks_by_tpl: dict[str, int] = {t.id: 0 for t in templates}
        for n, (p, info, sheet) in enumerate(counted):
            progress(f"finding symbols on sheet {info.sheet_number or p.number}", 15 + int(70 * n / max(1, len(counted))))
            if not templates:
                break
            sheet.counted = True
            excl = table_areas(p.number)
            tb = title_block_edge(p, self.gray(p), o.dpi)
            if tb:
                excl.append(tb)
            demo = demo_views(p, self.gray(p), o.dpi)
            if demo:
                excl += demo
                warnings.append(S.Warning(code="DEMO_VIEW_SKIPPED", page=p.number,
                                          message=f"Sheet {info.sheet_number or p.number} also has a demolition/existing plan. Its symbols were not counted."))
            for m in find_marks(p, self.gray(p), o.dpi, templates, o.threshold, excl, o.min_coverage):
                marks_by_tpl[m.template.id] += 1
                items.append(_item(m, len(items) + 1, info.type, "legend_match"))

        # Legend symbols drawn at another size than on the plans: retry those at other scales. Symbols found only
        # a few times are retried too, since a set can draw the same symbol at two sizes (a junction box drawn
        # smaller on the power plan than in the legend).
        missing = [t for t in templates if marks_by_tpl[t.id] < FEW]
        first_pass = list(items)
        if missing and counted:
            progress("retrying symbols at other sizes", 88)
            # One search per sheet and size for all missing symbols together: much faster than one per symbol.
            excl_by_page = {}
            for p, info, _ in counted:
                excl = table_areas(p.number)
                tb = title_block_edge(p, self.gray(p), o.dpi)
                if tb:
                    excl.append(tb)
                excl_by_page[p.number] = excl + demo_views(p, self.gray(p), o.dpi)
            left = list(missing)
            for sc in o.retry_scales:
                alts = []
                for t in left:
                    lp = pages[t.page - 1]
                    alt = make_template(t.id, t.name, t.kind, t.category, lp, self.gray(lp), o.dpi, t.bbox_pt, scale=sc)
                    if alt is not None:
                        if t.tag:  # t's box is the drawing alone; its letters are still required beside it
                            alt.tag, alt.text, alt.full = t.tag, "", None
                        alts.append(alt)
                if not alts:
                    continue
                found = []
                # Symbols already found at legend size need a closer match at another size: a north arrow or a
                # scale bar can pass for a resized receptacle.
                for group, bump in (([a for a in alts if marks_by_tpl[a.id] == 0], 0.05),
                                    ([a for a in alts if marks_by_tpl[a.id] > 0], 0.1)):
                    if not group:
                        continue
                    for p, info, _ in counted:
                        found += [(m, info) for m in find_marks(p, self.gray(p), o.dpi, group, o.threshold + bump,
                                                                excl_by_page[p.number], o.min_coverage)]
                # A smaller copy of one symbol can sit inside another symbol already found: keep the first find.
                found = [(m, info) for m, info in found if not _overlaps(m, first_pass)]
                # On scans a resized symbol matches loosely, so only symbols found nowhere are retried there.
                found = [(m, info) for m, info in found if marks_by_tpl[m.template.id] == 0 or m.page not in raster_pages]
                hit_ids = {m.template.id for m, _ in found}
                for m, info in found:
                    m.confidence = round(m.confidence * 0.85, 3)  # less sure when sizes disagree
                    items.append(_item(m, len(items) + 1, info.type, "legend_match"))
                for t in [t for t in left if t.id in hit_ids and marks_by_tpl[t.id] == 0]:
                    warnings.append(S.Warning(code="SYMBOL_SIZE_MISMATCH", page=t.page,
                                              message=f'"{t.name}" is drawn at {sc:g}x its legend size on the plans. Check these counts.'))
                left = [t for t in left if t.id not in hit_ids]
                if not left:
                    break
            for t in [t for t in left if marks_by_tpl[t.id] == 0]:
                warnings.append(S.Warning(code="SYMBOL_NOT_FOUND", page=t.page,
                                          message=f'"{t.name}" from the legend was not found on any plan sheet.'))
        # Lettered symbols ("J" in a square for a junction box): the plans often draw them at another size or line
        # weight than the legend, so picture matching misses some. Their letter is real text inside a small box:
        # find every boxed copy of the letter that no symbol already covers.
        lettered = [t for t in templates if re.fullmatch(r"[A-Z]{1,2}", t.text or "") and not t.bare_text and not t.tag
                    and t.kind not in LIGHT_KINDS]
        if lettered and counted:
            for p, info, _ in counted:
                excl = table_areas(p.number)
                tb = title_block_edge(p, self.gray(p), o.dpi)
                if tb:
                    excl.append(tb)
                excl += demo_views(p, self.gray(p), o.dpi)
                for m in _boxed_letters(p, lettered, excl):
                    if not _overlaps(m, items):
                        items.append(_item(m, len(items) + 1, info.type, "legend_match"))

        # No receptacle in the legend: look for the standard receptacle symbol on the plans instead.
        if counted and not any(l.kind in ("receptacle", "gfci") for l in legend):
            progress("looking for standard receptacle symbols", 91)
            std: dict[str, int] = {}
            for p, info, _ in counted:
                if info.type not in ("power_plan", "plan"):
                    continue
                excl = table_areas(p.number)
                tb = title_block_edge(p, self.gray(p), o.dpi)
                if tb:
                    excl.append(tb)
                excl += demo_views(p, self.gray(p), o.dpi)
                for m in find_standard(p, o.threshold, excl, o.min_coverage):
                    inside = _swallowed(m, items)
                    if inside is None:
                        continue
                    if inside:
                        # A legend letter ("D" for dimmer) matched part of this receptacle: the receptacle wins.
                        gone = {id(i) for i in inside}
                        items = [i for i in items if id(i) not in gone]
                    t = m.template
                    if t.id not in std:
                        std[t.id] = 0
                        legend.append(S.LegendSymbol(symbolId=t.id, page=p.number, bboxPt=list(m.bbox_pt), text=t.name,
                                                     kind=t.kind, category="Devices", mappedBy="rules"))
                    std[t.id] += 1
                    items.append(_item(m, len(items) + 1, info.type, "legend_match"))
            if std:
                warnings.append(S.Warning(code="STANDARD_SYMBOLS", message="This set has no receptacle legend, so receptacles were found by the standard symbol. Check these counts."))

        # Light fixtures listed in a fixture schedule (types A, B, EX1...) are counted by their tags on the plans.
        progress("reading fixture schedule", 93)
        if schedules and counted:
            light = [(p, info) for p, info, _ in counted if is_lighting_sheet(p, info)] or [(p, info) for p, info, _ in counted]
            done: set[str] = set()
            for sc in schedules:
                found: list[tuple] = []
                for ft in sc.types:
                    if ft.tag in done:
                        continue
                    done.add(ft.tag)
                    sid = f"sym_fx{len(done):03d}"
                    name = f"Type {ft.tag}: {ft.description}" if ft.description else f"Fixture type {ft.tag}"
                    kind = (kinds.kind_for(ft.description) or ("troffer", "Devices"))[0]
                    if kind not in ("troffer", "exit"):
                        kind = "troffer"
                    tag_items = []
                    for p, info in light:
                        excl = table_areas(p.number)
                        tb = title_block_edge(p, self.gray(p), o.dpi)
                        if tb:
                            excl.append(tb)
                        excl += demo_views(p, self.gray(p), o.dpi)
                        for w in find_tags(p, ft.tag, excl):
                            pad = 0.5 * w.size
                            tag_items.append(S.Item(id="", name=name, kind=kind, category="Devices", symbolId=sid, page=p.number,
                                                    viewportId=f"vp_{p.number}", sheetType=info.type,
                                                    bboxPt=[w.x0 - pad, w.top - pad, w.x1 + pad, w.bottom + pad],
                                                    tags={"fixtureType": ft.tag}, confidence=0.7, score=0.0, method="tag_count"))
                    # The same row may also have been read as a legend symbol (a schedule with a SYMBOL column).
                    x0, y0, x1, y1 = ft.bbox_pt
                    same_row = {l.symbolId for l in legend if l.page == ft.page
                                and x0 - 40 <= (l.bboxPt[0] + l.bboxPt[2]) / 2 <= x1 and y0 <= (l.bboxPt[1] + l.bboxPt[3]) / 2 <= y1}
                    found.append((ft, sid, name, kind, tag_items, same_row))
                # When the plans tag fixtures with their type, a type with no tags anywhere isn't used on this job,
                # and shapes matched for it are look-alikes (windows, table cells).
                tagged = sum(1 for f in found if f[4]) >= max(1, 0.5 * len(found))
                for ft, sid, name, kind, tag_items, same_row in found:
                    if tag_items:
                        legend.append(S.LegendSymbol(symbolId=sid, page=ft.page, bboxPt=list(ft.bbox_pt), text=name,
                                                     kind=kind, category="Devices", mappedBy="rules"))
                        # Tags on the plan are the surer count: drop the shape matches for this type.
                        items = [it for it in items if it.symbolId not in same_row] + tag_items
                    elif tagged:
                        items = [it for it in items if it.symbolId not in same_row]
                        warnings.append(S.Warning(code="SYMBOL_NOT_FOUND", page=ft.page,
                                                  message=f'Fixture type {ft.tag} from the schedule is not tagged on any lighting plan, so none were counted.'))
                    elif not same_row:
                        warnings.append(S.Warning(code="SYMBOL_NOT_FOUND", page=ft.page,
                                                  message=f'Fixture type {ft.tag} from the schedule was not found on any lighting plan.'))

            items = _drop_tagged_shapes(items)

        # A set with its own lighting plans counts switches and lights there. On the power plans they're background
        # (and their simple shapes, a letter "S" or a box, match furniture and receptacles).
        lighting_pages = {p.number for p, info, _ in counted if info.type == "lighting_plan"}
        if lighting_pages:
            power_pages = {p.number for p, info, _ in counted if info.type == "power_plan"}
            before = len(items)
            items = [it for it in items if not (it.page in power_pages and it.kind in ("switch",) + LIGHT_KINDS
                                                 and it.method != "tag_count")]
            if len(items) < before:
                warnings.append(S.Warning(code="POWER_PLAN_LIGHTING_SKIPPED",
                                          message="Switches and light fixtures are counted on the lighting plans only; matches on the power plans were left out."))

        # Overlapping drawings of the same item across retries: keep one per spot.
        items = _dedupe(items)

        raster = [p.number for p in pages if p.source == "raster"]
        if raster:
            warnings.append(S.Warning(code="SCANNED_PAGES", message=f"Pages {', '.join(map(str, raster))} are scanned images. Counts there are less certain; review them closely."))
        progress("done", 99)
        return S.AnalyzeResult(jobId=job_id, takeoffId=takeoff_id, modelVersion=MODEL_VERSION, createdAt=_now(),
                               sheets=sheets, legend=legend, items=items, lines=roll_up(items), warnings=warnings,
                               stats=S.Stats(ms=int((time.time() - t0) * 1000), pages=len(pages), llmCalls=0))

    # ----------------------------------------------------------------------------------------- find similar
    def find_similar(self, page_no: int, bbox_pt: list[float], job_id: str = "local", takeoff_id: str = "local",
                     pages: Optional[list[int]] = None, name: str = "Selected symbol") -> S.FindSimilarResult:
        t0 = time.time()
        o = self.opts
        src = self.doc.pages[page_no - 1]
        tpl = make_template("sym_example", name, "other", "Other", src, self.gray(src), o.dpi, tuple(bbox_pt))
        warnings: list[S.Warning] = []
        items: list[S.Item] = []
        if tpl is None:
            warnings.append(S.Warning(code="EMPTY_EXAMPLE", page=page_no, message="The selected box has no drawing in it."))
        else:
            todo = [self.doc.pages[n - 1] for n in pages] if pages else self.doc.pages
            for p in todo:
                info = read_sheet(p)
                if not info.counted or info.type == "legend":
                    continue
                excl = []
                tb = title_block_edge(p, self.gray(p), o.dpi)
                if tb:
                    excl.append(tb)
                for m in find_marks(p, self.gray(p), o.dpi, [tpl], o.threshold, excl, o.min_coverage):
                    items.append(_item(m, len(items) + 1, info.type, "example_match"))
        return S.FindSimilarResult(jobId=job_id, takeoffId=takeoff_id, modelVersion=MODEL_VERSION, createdAt=_now(),
                                   example=S.Example(page=page_no, bboxPt=list(bbox_pt)), items=items,
                                   lines=roll_up(items), warnings=warnings,
                                   stats=S.Stats(ms=int((time.time() - t0) * 1000), pages=len(self.doc.pages)))

    # ----------------------------------------------------------------------------------------- measure
    def measure(self, req: S.MeasureRequest) -> S.MeasureResponse:
        page = self.doc.pages[req.page - 1]
        segs = page.segments if (req.snap and page.source != "raster") else []
        pts: list[list[float]] = []
        snapped = 0
        for x, y in req.pointsPt:
            best = None
            for s in segs:
                px, py, d = _nearest_on_segment(x, y, s)
                if d <= req.snapTolPt and (best is None or d < best[2]):
                    best = (px, py, d)
            if best:
                snapped += 1
                pts.append([round(best[0], 2), round(best[1], 2)])
            else:
                pts.append([x, y])
        drawn_pt = sum(math.dist(a, b) for a, b in zip(pts, pts[1:]))
        drawn_ft = drawn_pt * req.ftPerPt
        length = (drawn_ft + req.extraFt) * (1 + req.wastePct / 100.0)
        return S.MeasureResponse(drawnFt=round(drawn_ft, 2), lengthFt=round(length, 2), snappedPt=pts, snappedCount=snapped)


def _nearest_on_segment(x: float, y: float, s: tuple[float, float, float, float]) -> tuple[float, float, float]:
    x0, y0, x1, y1 = s
    dx, dy = x1 - x0, y1 - y0
    L = dx * dx + dy * dy
    t = 0.0 if L == 0 else max(0.0, min(1.0, ((x - x0) * dx + (y - y0) * dy) / L))
    # Prefer corners: if close to an endpoint, snap there.
    for ex, ey in ((x0, y0), (x1, y1)):
        if math.hypot(x - ex, y - ey) < 4:
            return ex, ey, math.hypot(x - ex, y - ey)
    px, py = x0 + t * dx, y0 + t * dy
    return px, py, math.hypot(x - px, y - py)


FEW = 5  # symbols found fewer times than this are also searched for at other sizes


def _boxed_letters(page: PdfPage, templates: list[Template], excl: list) -> list[Mark]:
    """Each copy of a lettered symbol's letter written inside a small box (a square or circle drawn around it)
    on the page. With several symbols sharing a letter, the one whose legend box is closest in size wins."""
    pl = page._plumber
    boxes = [(r["x0"], r["top"], r["x1"], r["bottom"]) for r in list(pl.rects) + list(pl.curves)
             if 4 < r["x1"] - r["x0"] < 40 and 4 < r["bottom"] - r["top"] < 40]
    out = []
    for w in page.words:
        txt = w.text.strip().upper()
        cands = [t for t in templates if t.text == txt]
        if not cands:
            continue
        cx, cy = (w.x0 + w.x1) / 2, (w.top + w.bottom) / 2
        if any(e[0] <= cx <= e[2] and e[1] <= cy <= e[3] for e in excl):
            continue
        h = w.bottom - w.top
        # Snug: the box holds the letter with at most about a letter's height to spare on each side.
        around = [b for b in boxes if b[0] <= w.x0 + 0.5 and w.x1 - 0.5 <= b[2] and b[1] <= w.top + 0.5 and w.bottom - 0.5 <= b[3]
                  and b[2] - b[0] < (w.x1 - w.x0) + 3 * h and b[3] - b[1] < 3 * h
                  and 0.7 < (b[2] - b[0]) / max(b[3] - b[1], 1e-6) < 1.4]
        if not around:
            continue
        b = min(around, key=lambda b: (b[2] - b[0]) * (b[3] - b[1]))
        side = max(b[2] - b[0], b[3] - b[1])
        t = min(cands, key=lambda t: abs(max(t.bbox_pt[2] - t.bbox_pt[0], t.bbox_pt[3] - t.bbox_pt[1]) - side))
        out.append(Mark(template=t, page=page.number, bbox_pt=b, rotation=0, score=0.8, coverage=1.0, extra=0.0,
                        confidence=0.75))
    return out


def _overlaps(m: Mark, items: list[S.Item]) -> bool:
    x0, y0, x1, y1 = m.bbox_pt
    a = (x1 - x0) * (y1 - y0)
    for it in items:
        if it.page != m.page:
            continue
        b = it.bboxPt
        ix = max(0.0, min(x1, b[2]) - max(x0, b[0]))
        iy = max(0.0, min(y1, b[3]) - max(y0, b[1]))
        inter = ix * iy
        if inter > 0.3 * min(a, (b[2] - b[0]) * (b[3] - b[1])):
            return True
    return False


LIGHT_KINDS = ("troffer", "exit")


def _drop_tagged_shapes(items: list[S.Item]) -> list[S.Item]:
    """A light fixture matched by its legend shape with a schedule type tag written beside it is already counted
    by that tag. Drop the shape match so the fixture isn't counted twice. Any other small symbol matched right
    against a fixture tag is that fixture mistaken for it (a dimmer "D" matching a square downlight). Only switches:
    other small devices (a data plate) do sit next to light fixtures."""
    tags = [it for it in items if it.method == "tag_count"]
    if not tags:
        return items
    out = []
    for it in items:
        if it.method != "tag_count":
            b = it.bboxPt
            size = max(b[2] - b[0], b[3] - b[1])
            # Only small symbols (a letter "S" or "D") are easily mistaken for a fixture, and only right at its tag.
            # A ceiling sensor is drawn as a ringed "OS" and often sits right beside a fixture: not mistaken for one.
            # (A wall dimmer with a sensor is still a letter, "D" or "DOS".)
            nm = (it.name or "").upper()
            letter = it.kind == "switch" and size < 14 and not (SENSOR.search(nm) and not re.search(r"DIMMER|SWITCH", nm))
            reach = 1.5 * max(size, 12.0) if it.kind in LIGHT_KINDS else (0.3 * max(size, 10.0) if letter else -1.0)
            if any(t.page == it.page and max(t.bboxPt[0] - b[2], b[0] - t.bboxPt[2], 0) < reach
                   and max(t.bboxPt[1] - b[3], b[1] - t.bboxPt[3], 0) < reach for t in tags):
                continue
        out.append(it)
    return out


def _swallowed(m: Mark, items: list[S.Item]) -> Optional[list[S.Item]]:
    """The items a larger symbol found here covers. None when it overlaps something it doesn't explain."""
    x0, y0, x1, y1 = m.bbox_pt
    a = (x1 - x0) * (y1 - y0)
    out = []
    for it in items:
        if it.page != m.page:
            continue
        b = it.bboxPt
        ix = max(0.0, min(x1, b[2]) - max(x0, b[0]))
        iy = max(0.0, min(y1, b[3]) - max(y0, b[1]))
        ab = (b[2] - b[0]) * (b[3] - b[1])
        if ix * iy <= 0.3 * min(a, ab):
            continue
        if m.score >= 0.75 and ab < 0.8 * a and ix * iy >= 0.6 * ab and it.method == "legend_match":
            out.append(it)
        else:
            return None
    return out


def _dedupe(items: list[S.Item]) -> list[S.Item]:
    out: list[S.Item] = []
    for it in sorted(items, key=lambda i: -i.confidence):
        cx, cy = (it.bboxPt[0] + it.bboxPt[2]) / 2, (it.bboxPt[1] + it.bboxPt[3]) / 2
        if any(o.page == it.page and abs((o.bboxPt[0] + o.bboxPt[2]) / 2 - cx) < 4 and abs((o.bboxPt[1] + o.bboxPt[3]) / 2 - cy) < 4
               for o in out):
            continue
        out.append(it)
    out.sort(key=lambda i: (i.page, i.bboxPt[1], i.bboxPt[0]))
    for n, it in enumerate(out, 1):
        it.id = f"mk_{n:05d}"
    return out


def analyze_bytes(pdf: bytes, options: Optional[Options] = None, **kw) -> S.AnalyzeResult:
    e = Engine(pdf, options)
    try:
        return e.analyze(**kw)
    finally:
        e.close()
