"""A legend built by the AI for drawing sets that have none. The AI reads the plans piece by piece,
names each different electrical symbol it sees, and points at one clear example. That example,
cut from the plan, becomes the legend row the counting uses, exactly like a printed legend."""
from __future__ import annotations

import logging
import re
from concurrent.futures import ThreadPoolExecutor

import numpy as np

from .legend import LegendRow
from .llm import AIProvider
from .pdfdoc import PdfPage
from .plan_look import LOOK_DPI, MAX_TILES_PER_PAGE, WORKERS, _tiles
from .schema import Sheet

log = logging.getLogger(__name__)

MAX_PAGES = 3
MAX_SYMBOLS = 30
PREFERRED = ("power_plan", "lighting_plan", "plan", "enlarged_plan")


def _norm(name: str) -> str:
    return re.sub(r"[^a-z0-9]+", " ", name.lower()).strip()


def build_legend(llm: AIProvider, pages: list[PdfPage], sheets: dict[int, Sheet], match_dpi: int) -> list[LegendRow]:
    ranked = sorted((p for p in pages if sheets.get(p.number) and sheets[p.number].viewports),
                    key=lambda p: PREFERRED.index(sheets[p.number].type) if sheets[p.number].type in PREFERRED else 9)
    k = LOOK_DPI / 72.0
    jobs = []
    for page in ranked[:MAX_PAGES]:
        gray = page.render_gray(LOOK_DPI)
        boxes = _tiles(sheets[page.number], k, gray.shape)
        if not boxes or len(boxes) > MAX_TILES_PER_PAGE:
            continue
        jobs += [(page, b, np.ascontiguousarray(gray[b[1]:b[3], b[0]:b[2]])) for b in boxes]

    def ask(job):
        page, b, img = job
        try:
            return page, b, llm.build_legend(img)
        except Exception as e:  # a failed tile never fails the job
            log.warning("legend building failed on p%s: %s", page.number, e)
            return page, b, None

    with ThreadPoolExecutor(WORKERS) as ex:
        answers = list(ex.map(ask, jobs))
    if jobs and all(a[2] is None for a in answers):
        raise RuntimeError("every legend building request failed")

    rows: dict[str, LegendRow] = {}
    m = match_dpi / 72.0
    for page, b, ans in answers:
        for a in ans or []:
            name = (a.get("name") or "").strip()
            key = _norm(name)
            if not key or key in rows or len(rows) >= MAX_SYMBOLS or a.get("kind") == "other":
                continue
            tw, th = b[2] - b[0], b[3] - b[1]
            x0 = (b[0] + max(0, min(1000, a["x0"])) / 1000 * tw) / k
            y0 = (b[1] + max(0, min(1000, a["y0"])) / 1000 * th) / k
            x1 = (b[0] + max(0, min(1000, a["x1"])) / 1000 * tw) / k
            y1 = (b[1] + max(0, min(1000, a["y1"])) / 1000 * th) / k
            if x1 - x0 < 3 or y1 - y0 < 3 or x1 - x0 > 120 or y1 - y0 > 120:
                continue  # not a symbol-sized box
            g = page.render_gray(match_dpi)
            crop = g[int(y0 * m):int(y1 * m) + 1, int(x0 * m):int(x1 * m) + 1]
            if crop.size == 0 or (crop < 128).mean() < 0.03:
                continue
            rows[key] = LegendRow(page.number, name, (x0, y0, x1, y1), crop.copy())
    return list(rows.values())
