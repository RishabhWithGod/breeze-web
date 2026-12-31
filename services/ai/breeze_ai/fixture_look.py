"""The AI's fixture look: lights counted by type tag are checked against the AI counting the fixtures
themselves. On lighting plans one tag often labels a row or a room of lights, and a lone letter (A, B)
also turns up in notes and room names, so the tag count alone is often off.

The AI reads each lighting plan twice, on tile grids shifted against each other, with the fixture
schedule's types, and points at every fixture with the type it belongs to. Per sheet and type:
- a tag the AI saw a fixture beside gets a vote per look, as in the device look;
- a fixture both looks saw with no tag beside it (the rest of a tagged row) is added;
- when both looks agree on how many fixtures of a type a sheet has, the count is settled without review;
- a tag neither look saw a fixture beside, and every added fixture, gets a close-up check: The AI sees
  just that spot and says whether it is a fixture tag (else the tag is dropped) or a fixture of that type
  (else it is not added).
"""
from __future__ import annotations

import logging
from concurrent.futures import ThreadPoolExecutor

import numpy as np

from .count import Found, Symbol
from .fixtures import FixtureType
from .llm import AIProvider
from .pdfdoc import PdfPage
from .plan_look import LOOK_DPI, MAX_TILES_PER_PAGE, OVERLAP_PX, PASSES, TILE_PX, WORKERS, _tiles
from .schema import Sheet

log = logging.getLogger(__name__)

MAX_PAGES = 12
TAG_REACH_PT = 48.0   # a tag is written beside its fixture
SAME_PT = 9.0         # two points closer than this are one fixture (tiles overlap)
FIXTURE_PT = 14.0     # box drawn around a fixture only the AI pointed at
CHECK_DPI = 150       # close-up checks
CHECK_PT = 110.0      # side of a close-up, in points: the fixture or tag plus what is around it
CHECK_BATCH = 12


def _agree(a: int, b: int) -> bool:
    """Two looks agree on a count when they are equal, or within 5% on big counts."""
    return a == b or (min(a, b) >= 20 and abs(a - b) <= 0.05 * max(a, b))


def fixture_look(llm: AIProvider, pages: list[PdfPage], sheets: dict[int, Sheet], types: list[FixtureType],
                 tag_sym: dict[str, Symbol], tag_found: list[Found], passes: int = PASSES,
                 untagged: frozenset[int] = frozenset()) -> tuple[list[Found], dict]:
    """Returns the tag finds with votes (disconfirmed ones marked), plus fixtures only the AI saw,
    and stats {pages, settled, added, dropped}. Pages in untagged are looked at even with no tag
    found on them (lettering read by text recognition, which drops lone letters)."""
    tags = [t.tag for t in types]
    listing = [(t.tag, t.description[:90]) for t in types]
    k = LOOK_DPI / 72.0
    with_tags = {f.page for f in tag_found} | set(untagged)
    jobs = []
    looked: set[int] = set()
    for page in pages:
        if len(looked) >= MAX_PAGES:
            break
        if page.number not in with_tags:
            continue
        sheet = sheets.get(page.number)
        if sheet is None or not sheet.viewports:
            continue
        gray = page.render_gray(LOOK_DPI)
        grids = [_tiles(sheet, k, gray.shape, shift=(TILE_PX // 2) * p) for p in range(passes)]
        if not grids[0] or len(grids[0]) > MAX_TILES_PER_PAGE:
            continue
        looked.add(page.number)
        for p, boxes in enumerate(grids):
            for b in boxes:
                jobs.append((p, page.number, b, np.ascontiguousarray(gray[b[1]:b[3], b[0]:b[2]])))
        page.release()
    if not jobs:
        return tag_found, {"pages": 0, "settled": 0, "added": 0, "dropped": 0}

    def ask(job):
        p, num, b, img = job
        try:
            return p, num, b, llm.find_fixtures(listing, img)
        except Exception as e:  # a failed tile never fails the job
            log.warning("fixture look failed on p%s: %s", num, e)
            return p, num, b, None

    with ThreadPoolExecutor(WORKERS) as ex:
        answers = list(ex.map(ask, jobs))
    if all(a[3] is None for a in answers):
        raise RuntimeError("every fixture look request failed")
    failed_pages = {num for _, num, _, ans in answers if ans is None}

    # each look's fixtures in page coordinates, one per fixture
    looks: list[list[tuple[int, str, float, float]]] = [[] for _ in range(passes)]
    for p, num, b, ans in answers:
        for a in ans or []:
            tag = str(a.get("type", "")).strip().upper()
            if tag not in tags:
                continue
            x = (b[0] + min(1000, max(0, int(a.get("x", 0)))) / 1000 * (b[2] - b[0])) / k
            y = (b[1] + min(1000, max(0, int(a.get("y", 0)))) / 1000 * (b[3] - b[1])) / k
            if any(q[0] == num and q[1] == tag and abs(q[2] - x) < SAME_PT and abs(q[3] - y) < SAME_PT for q in looks[p]):
                continue
            looks[p].append((num, tag, x, y))

    def centre(f: Found) -> tuple[float, float]:
        return (f.bbox_pt[0] + f.bbox_pt[2]) / 2, (f.bbox_pt[1] + f.bbox_pt[3]) / 2

    stats = {"pages": len(looked), "settled": 0, "added": 0, "dropped": 0}
    disputed: list[tuple[int, str, Found, bool]] = []
    out = [f for f in tag_found if f.page not in looked or f.page in failed_pages]
    look_counts: dict[tuple[int, str], list[int]] = {}
    for num in sorted(looked - failed_pages):
        for tag in tags:
            mine = [f for f in tag_found if f.page == num and f.tags.get("type") == tag]
            pts = [[(x, y) for n, t, x, y in look if n == num and t == tag] for look in looks]
            counts = [len(p) for p in pts]
            if not mine and not any(counts):
                continue
            look_counts[(num, tag)] = counts
            for f in mine:
                f.tags["votes"] = "1"
            # each look's fixtures: a tag claims the nearest fixture beside it, the rest stay unclaimed
            unclaimed: list[list[tuple[float, float]]] = []
            for p, ps in enumerate(pts):
                free = list(ps)
                for f in mine:
                    cx, cy = centre(f)
                    best = min(free, key=lambda q: (q[0] - cx) ** 2 + (q[1] - cy) ** 2, default=None)
                    if best is not None and abs(best[0] - cx) < TAG_REACH_PT and abs(best[1] - cy) < TAG_REACH_PT:
                        f.tags["votes"] = str(int(f.tags["votes"]) + 1)
                        free.remove(best)
                unclaimed.append(free)
            settled = len(counts) >= 2 and all(_agree(c, counts[0]) for c in counts) and counts[0] > 0
            # fixtures with no tag beside them that both looks saw: the rest of a tagged row
            # (only those both looks saw: adding ones a single look saw, even after a close-up yes, put
            # look-alikes into exact counts on Stugots, C1 19 for 18 tags and P1 7 for 6)
            extra: list[tuple[float, float, int]] = []
            for x, y in unclaimed[0]:
                if all(any(abs(x - qx) < SAME_PT * 1.5 and abs(y - qy) < SAME_PT * 1.5 for qx, qy in other) for other in unclaimed[1:]):
                    extra.append((x, y, len(unclaimed)))
            for f in mine:
                if f.tags["votes"] == "1":
                    disputed.append((num, tag, f, True))  # neither look saw a fixture beside it: a stray letter?
                elif settled:
                    f.tags["settled"] = "1"
            h = FIXTURE_PT / 2
            for x, y, seen in extra:
                f = Found(tag_sym[tag], num, (x - h, y - h, x + h, y + h), 0, 0.0, {"by": "ai", "votes": str(seen), "type": tag})
                disputed.append((num, tag, f, False))  # the rest of a tagged row, or a look-alike?
            stats["settled"] += int(settled)
            out += mine

    # close-up checks: a disputed tag is dropped, and an added fixture kept, only on the AI's word at close range
    desc = {t.tag: t.description[:120] for t in types}
    pages_by_num = {p.number: p for p in pages}
    groups: dict[tuple[str, bool], list[tuple[int, Found]]] = {}
    for num, tag, f, at_tag in disputed:
        groups.setdefault((tag, at_tag), []).append((num, f))
    kv = CHECK_DPI / 72.0
    checks = []  # (tag, at_tag, batch, crops): cut out first, then asked all at once
    for (tag, at_tag), its in groups.items():
        for b in range(0, len(its), CHECK_BATCH):
            batch = its[b:b + CHECK_BATCH]
            crops = []
            for num, f in batch:
                g = pages_by_num[num].render_gray(CHECK_DPI)
                cx, cy = centre(f)
                r = CHECK_PT / 2
                crops.append(np.ascontiguousarray(g[int(max(0, (cy - r) * kv)):int((cy + r) * kv), int(max(0, (cx - r) * kv)):int((cx + r) * kv)]))
            checks.append((tag, at_tag, batch, crops))

    def check(c):
        tag, at_tag, batch, crops = c
        try:
            return llm.verify_fixtures(tag, desc.get(tag, ""), crops, at_tag)
        except Exception as e:  # a failed check leaves the count for review
            log.warning("fixture check failed: %s", e)
            return [None] * len(batch)

    with ThreadPoolExecutor(WORKERS) as ex:
        results = list(ex.map(check, checks))
    for (tag, at_tag, batch, _), answers_ in zip(checks, results):
        for (num, f), ok in zip(batch, answers_):
            if at_tag:
                if ok is False:
                    f.tags["checked"] = "ai_rejected"
                    stats["dropped"] += 1
                elif ok:
                    f.tags["votes"] = "2"
                    f.tags["checked"] = "ai"
                    f.tags["settled"] = "1"
            elif ok:
                f.tags["settled"] = "1"
                f.tags["checked"] = "ai"
                out.append(f)
                stats["added"] += 1
    # a sheet's count of a type that neither of the AI's own counts backs (both looks saw more, or
    # both fewer) is off somewhere: a row labelled by one tag, or stray letters. It goes to review.
    for (num, tag), counts in look_counts.items():
        kept = [f for f in out if f.page == num and f.tags.get("type") == tag and f.tags.get("checked") != "ai_rejected"]
        n = len(kept)
        if not any(_agree(n, c) for c in counts) and not (min(counts) <= n <= max(counts)):
            stats["off"] = stats.get("off", 0) + 1
            for f in kept:
                f.tags["off_looks"] = "1"
    return out, stats
