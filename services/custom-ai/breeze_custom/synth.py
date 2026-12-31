"""Synthetic electrical plan sets with a known answer key.

Each set is a real PDF (legend, lighting and power plans, a panel schedule sheet) plus a JSON answer key that
lists every symbol placed, where, and how it is rotated. The engine's job is to reproduce the key from the PDF
alone. The same key doubles as training labels for the detector.

Coordinates in the key are PDF points, origin top-left, y down (what the PDF readers report). reportlab draws
from the bottom-left, so `_y` flips. Everything is driven by one seed, so a set can always be rebuilt.
"""
from __future__ import annotations

import io
import json
import math
import random
from dataclasses import asdict, dataclass, field
from typing import Callable, Optional

from reportlab.lib.utils import ImageReader
from reportlab.pdfgen import canvas

W, H = 2592.0, 1728.0  # ARCH D, 36 x 24 in
DRAW = (90.0, 90.0, 2230.0, 1640.0)  # drawing area inside the border, left of the title block
TITLE_X = 2250.0
SCALE_TEXT = '1/8" = 1\'-0"'
FT_PER_PT = 1 / 0.125 / 72

Canvas = canvas.Canvas


def _y(y: float) -> float:
    return H - y


# ---------------------------------------------------------------------------------------------- symbols
# Each draw function draws the symbol centred on the current origin (already translated and rotated).
# `box` is the symbol's extent at rotation 0 as (x0, y0, x1, y1) offsets from the centre, top-left/y-down.

def _duplex(c: Canvas) -> None:
    c.circle(0, 0, 7)
    c.line(-3, -11, -3, 11)
    c.line(3, -11, 3, 11)


def _gfci(c: Canvas) -> None:
    _duplex(c)
    c.setFont("Helvetica-Bold", 7)
    c.drawString(10, -2.5, "GFI")


def _quad(c: Canvas) -> None:
    c.circle(0, 0, 7)
    c.line(-3, -11, -3, 11)
    c.line(3, -11, 3, 11)
    c.line(-11, -3, 11, -3)
    c.line(-11, 3, 11, 3)


def _switch(c: Canvas) -> None:
    c.setFont("Helvetica-Bold", 14)
    c.drawCentredString(0, -5, "S")


def _switch3(c: Canvas) -> None:
    c.setFont("Helvetica-Bold", 14)
    c.drawCentredString(-2, -5, "S")
    c.setFont("Helvetica-Bold", 8)
    c.drawString(3.5, -8, "3")


def _troffer(c: Canvas) -> None:
    c.rect(-16, -8, 32, 16)
    c.line(-16, -8, 16, 8)


def _downlight(c: Canvas) -> None:
    c.circle(0, 0, 6)
    c.circle(0, 0, 2, fill=1)


def _exit(c: Canvas) -> None:
    c.circle(0, 0, 8)
    c.wedge(-8, -8, 8, 8, 0, 90, fill=1)
    c.wedge(-8, -8, 8, 8, 180, 90, fill=1)


def _jbox(c: Canvas) -> None:
    c.circle(0, 0, 7)
    c.setFont("Helvetica-Bold", 9)
    c.drawCentredString(0, -3.2, "J")


def _panel(c: Canvas) -> None:
    c.rect(-20, -6, 40, 12)
    p = c.beginPath()
    p.moveTo(-20, -6)
    p.lineTo(20, -6)
    p.lineTo(20, 6)
    p.close()
    c.drawPath(p, fill=1, stroke=1)


def _occ(c: Canvas) -> None:
    c.circle(0, 0, 8)
    c.setFont("Helvetica-Bold", 7)
    c.drawCentredString(0, -2.5, "OS")


def _diffuser(c: Canvas) -> None:  # mechanical, not electrical: never in the legend
    c.rect(-10, -10, 20, 20)
    c.line(-10, -10, 10, 10)
    c.line(-10, 10, 10, -10)


def _smoke(c: Canvas) -> None:  # fire alarm, not in an electrical legend
    c.circle(0, 0, 8)
    c.setFont("Helvetica-Bold", 7)
    c.drawCentredString(0, -2.5, "SD")


@dataclass(frozen=True)
class SymbolType:
    name: str
    description: str
    kind: str
    draw: Callable[[Canvas], None]
    box: tuple[float, float, float, float]
    rotations: tuple[int, ...] = (0,)
    sheet: str = "power"  # which plan it lives on: power or lighting
    wall: bool = False  # drawn against a wall


SYMBOLS: dict[str, SymbolType] = {s.name: s for s in [
    SymbolType("duplex", "DUPLEX RECEPTACLE, 20A, 125V, NEMA 5-20R", "receptacle", _duplex, (-7, -11, 7, 11), (0, 90), wall=True),
    SymbolType("gfci", "GFCI DUPLEX RECEPTACLE, 20A, 125V", "gfci", _gfci, (-7, -11, 24, 11), (0,), wall=True),
    SymbolType("quad", "QUADRUPLEX RECEPTACLE, 20A, 125V", "receptacle", _quad, (-11, -11, 11, 11), (0,), wall=True),
    SymbolType("switch", "SINGLE POLE SWITCH, 20A, 120/277V", "switch", _switch, (-5, -10, 5, 5), (0,), "lighting", True),
    SymbolType("switch3", "THREE-WAY SWITCH, 20A", "switch", _switch3, (-7, -10, 9, 8), (0,), "lighting", True),
    SymbolType("troffer", "2X4 LED TROFFER, TYPE A", "troffer", _troffer, (-16, -8, 16, 8), (0, 90), "lighting"),
    SymbolType("downlight", "6 IN LED DOWNLIGHT, TYPE B", "troffer", _downlight, (-6, -6, 6, 6), (0,), "lighting"),
    SymbolType("exit", "EXIT SIGN, SINGLE FACE, BATTERY BACKUP", "exit", _exit, (-8, -8, 8, 8), (0, 90), "lighting"),
    SymbolType("jbox", "JUNCTION BOX, 4 IN SQUARE", "junction", _jbox, (-7, -7, 7, 7), (0,)),
    SymbolType("panel", "PANELBOARD, SURFACE MOUNTED", "panel", _panel, (-20, -6, 20, 6), (0, 90, 180, 270), wall=True),
    SymbolType("occ", "CEILING OCCUPANCY SENSOR", "switch", _occ, (-8, -8, 8, 8), (0,), "lighting"),
]}
DISTRACTORS: dict[str, SymbolType] = {s.name: s for s in [
    SymbolType("diffuser", "SUPPLY DIFFUSER", "other", _diffuser, (-10, -10, 10, 10), (0,), "lighting"),
    SymbolType("smoke", "SMOKE DETECTOR", "other", _smoke, (-8, -8, 8, 8), (0,), "lighting"),
]}


def rotated_box(st: SymbolType, x: float, y: float, rot: int) -> list[float]:
    """Symbol extent on the page. Rotation is clockwise on the page, as in the PDF."""
    x0, y0, x1, y1 = st.box
    pts = [(x0, y0), (x1, y0), (x1, y1), (x0, y1)]
    a = math.radians(rot)
    ca, sa = math.cos(a), math.sin(a)
    rp = [(px * ca - py * sa, px * sa + py * ca) for px, py in pts]
    return [round(x + min(p[0] for p in rp), 2), round(y + min(p[1] for p in rp), 2),
            round(x + max(p[0] for p in rp), 2), round(y + max(p[1] for p in rp), 2)]


def draw_symbol(c: Canvas, st: SymbolType, x: float, y: float, rot: int = 0, lw: float = 1.1) -> None:
    c.saveState()
    c.translate(x, _y(y))
    c.rotate(-rot)  # clockwise on the page
    c.setLineWidth(lw)
    st.draw(c)
    c.restoreState()


# ---------------------------------------------------------------------------------------------- answer key
@dataclass
class Placed:
    symbol: str
    page: int
    x: float
    y: float
    rot: int
    bboxPt: list[float]
    counted: bool  # False for distractors that are not in the legend


@dataclass
class AnswerKey:
    seed: int
    scanned: bool
    legendOnPlan: bool
    legend: list[dict]  # [{symbol, description, kind, page}]
    sheets: list[dict]  # [{page, sheetNumber, title, type, scale, ftPerPt, scanned}]
    placed: list[Placed] = field(default_factory=list)
    runs: list[dict] = field(default_factory=list)  # [{page, pathPt, lengthFt}]

    def counts(self) -> dict[str, int]:
        out: dict[str, int] = {}
        for p in self.placed:
            if p.counted:
                out[p.symbol] = out.get(p.symbol, 0) + 1
        return out

    def to_json(self) -> str:
        d = asdict(self)
        d["counts"] = self.counts()
        return json.dumps(d, indent=1)

    @classmethod
    def from_json(cls, s: str) -> "AnswerKey":
        d = json.loads(s)
        d.pop("counts", None)
        d["placed"] = [Placed(**p) for p in d["placed"]]
        return cls(**d)


# ---------------------------------------------------------------------------------------------- sheet parts
def text(c: Canvas, x: float, y: float, s: str, size: float = 8, font: str = "Helvetica") -> None:
    c.setFont(font, size)
    c.drawString(x, _y(y), s)


def border_and_title(c: Canvas, number: str, title: str, scale: Optional[str]) -> None:
    c.setLineWidth(2)
    c.rect(60, _y(H - 60), W - 120, H - 120)
    c.line(TITLE_X, _y(60), TITLE_X, _y(H - 60))
    c.setLineWidth(0.8)
    for yy in (360, 900, 1200, 1400, 1520):
        c.line(TITLE_X, _y(yy), W - 60, _y(yy))
    text(c, TITLE_X + 20, 120, "BREEZE TEST ENGINEERS", 14, "Helvetica-Bold")
    text(c, TITLE_X + 20, 145, "123 SAMPLE STREET", 8)
    text(c, TITLE_X + 20, 400, "PROJECT:", 7)
    text(c, TITLE_X + 20, 420, "SAMPLE MIDDLE SCHOOL", 10, "Helvetica-Bold")
    text(c, TITLE_X + 20, 940, "REVISIONS", 7)
    text(c, TITLE_X + 20, 1240, "SHEET TITLE", 7)
    text(c, TITLE_X + 20, 1270, title, 11, "Helvetica-Bold")
    if scale:
        text(c, TITLE_X + 20, 1440, f"SCALE: {scale}", 9)
    text(c, TITLE_X + 20, 1470, "DATE: 10/30/2026", 8)
    text(c, TITLE_X + 20, 1610, number, 28, "Helvetica-Bold")


@dataclass
class Room:
    x0: float
    y0: float
    x1: float
    y1: float
    name: str


def floor_plan(c: Canvas, rnd: random.Random, area: tuple[float, float, float, float]) -> list[Room]:
    """Draws walls, doors and room names. Returns the rooms so devices can be placed in them."""
    ax0, ay0, ax1, ay1 = area
    cols = rnd.randint(3, 5)
    rows = 2
    corridor = 110.0
    xs = [ax0 + (ax1 - ax0) * i / cols for i in range(cols + 1)]
    xs = [xs[0]] + [x + rnd.uniform(-40, 40) for x in xs[1:-1]] + [xs[-1]]
    mid = (ay0 + ay1) / 2
    bands = [(ay0, mid - corridor / 2), (mid + corridor / 2, ay1)]
    rooms: list[Room] = []
    names = ["CLASSROOM", "OFFICE", "STORAGE", "LAB", "CONFERENCE", "WORKROOM", "LIBRARY", "MUSIC"]
    c.setLineWidth(3.2)
    c.rect(ax0, _y(ay1), ax1 - ax0, ay1 - ay0)
    c.setLineWidth(2.2)
    no = 101
    for (by0, by1) in bands:
        c.line(ax0, _y(by0 if by0 != ay0 else by1), ax1, _y(by0 if by0 != ay0 else by1))
        for i in range(cols):
            x0, x1 = xs[i], xs[i + 1]
            if i > 0:
                c.line(x0, _y(by0), x0, _y(by1))
            rooms.append(Room(x0, by0, x1, by1, f"{rnd.choice(names)} {no}"))
            no += 1
            # door swing on the corridor wall
            dx = x0 + rnd.uniform(30, max(40, x1 - x0 - 70))
            wy = by1 if by0 == ay0 else by0
            sgn = -1 if by0 == ay0 else 1
            c.setLineWidth(0.7)
            c.line(dx, _y(wy), dx, _y(wy + sgn * 36))
            c.arc(dx - 36, _y(wy + 36), dx + 36, _y(wy - 36), 0 if sgn < 0 else 270, 90)
            c.setLineWidth(2.2)
    for r in rooms:
        text(c, (r.x0 + r.x1) / 2 - 45, (r.y0 + r.y1) / 2, r.name, 10, "Helvetica-Bold")
    text(c, ax0 + 40, mid + 5, "CORRIDOR 100", 10, "Helvetica-Bold")
    return rooms


def legend_table(c: Canvas, rnd: random.Random, x: float, y: float, types: list[SymbolType], heading: str) -> float:
    """Symbol | description table. Returns the bottom y."""
    text(c, x, y, heading, 12, "Helvetica-Bold")
    y += 18
    row_h = 34.0
    width = 300.0
    c.setLineWidth(0.5)
    c.rect(x, _y(y + 22 + row_h * len(types)), width, 22 + row_h * len(types))
    text(c, x + 10, y + 14, "SYMBOL", 7, "Helvetica-Bold")
    text(c, x + 70, y + 14, "DESCRIPTION", 7, "Helvetica-Bold")
    c.line(x + 60, _y(y), x + 60, _y(y + 22 + row_h * len(types)))
    y += 22
    for st in types:
        c.line(x, _y(y), x + width, _y(y))
        cy = y + row_h / 2
        draw_symbol(c, st, x + 30 - (st.box[0] + st.box[2]) / 2, cy - (st.box[1] + st.box[3]) / 2, 0)
        words = st.description.split(", ")
        if len(st.description) > 34 and len(words) > 1:  # wrap long descriptions onto two lines
            text(c, x + 70, cy - 2, ", ".join(words[:-1]) + ",", 7.5)
            text(c, x + 70, cy + 8, words[-1], 7.5)
        else:
            text(c, x + 70, cy + 3, st.description, 7.5)
        y += row_h
    return y


def _far_enough(x: float, y: float, taken: list[tuple[float, float, float]], r: float) -> bool:
    return all((x - tx) ** 2 + (y - ty) ** 2 > (r + tr + 14) ** 2 for tx, ty, tr in taken)


def place_devices(c: Canvas, rnd: random.Random, page: int, rooms: list[Room], types: list[SymbolType],
                  avoid: list[tuple[float, float, float, float]], key: AnswerKey, counted: bool,
                  density: tuple[int, int]) -> list[tuple[float, float, float]]:
    taken: list[tuple[float, float, float]] = []
    spots: list[tuple[float, float, float]] = []
    for st in types:
        n = rnd.randint(*density)
        r = max(abs(v) for v in st.box)
        for _ in range(n):
            for _try in range(60):
                room = rnd.choice(rooms)
                rot = rnd.choice(st.rotations)
                if st.wall:
                    side = rnd.choice(["l", "r", "t", "b"])
                    off = 9 + r * 0.9
                    if side in "lr":
                        x = room.x0 + off if side == "l" else room.x1 - off - (st.box[2] - 7 if st.name == "gfci" else 0)
                        y = rnd.uniform(room.y0 + 40, room.y1 - 40)
                    else:
                        x = rnd.uniform(room.x0 + 40, room.x1 - 60)
                        y = room.y0 + off if side == "t" else room.y1 - off
                        if st.name == "duplex":
                            rot = 90
                else:
                    x = rnd.uniform(room.x0 + 40, room.x1 - 40)
                    y = rnd.uniform(room.y0 + 50, room.y1 - 40)
                box = rotated_box(st, x, y, rot)
                labels = [((r.x0 + r.x1) / 2 - 50, (r.y0 + r.y1) / 2 - 12, (r.x0 + r.x1) / 2 + 75, (r.y0 + r.y1) / 2 + 4) for r in rooms]
                if any(box[2] > a[0] and box[0] < a[2] and box[3] > a[1] and box[1] < a[3] for a in labels):
                    continue
                if any(box[2] > a[0] - 8 and box[0] < a[2] + 8 and box[3] > a[1] - 8 and box[1] < a[3] + 8 for a in avoid):
                    continue
                if _far_enough(x, y, taken, r):
                    break
            else:
                continue
            draw_symbol(c, st, x, y, rot)
            taken.append((x, y, r))
            spots.append((x, y, r))
            key.placed.append(Placed(st.name, page, round(x, 2), round(y, 2), rot, box, counted))
            if counted and rnd.random() < 0.35:  # circuit tag next to some devices
                text(c, x + r + 4, y - r - 2, f"LP-1-{rnd.randint(1, 42)}", 6)
    return spots


def wires(c: Canvas, rnd: random.Random, spots: list[tuple[float, float, float]]) -> None:
    """Curved branch circuits between nearby devices, as engineers draw them."""
    c.setLineWidth(0.9)
    for i, (x, y, r) in enumerate(spots):
        if rnd.random() > 0.55:
            continue
        near = sorted((((x - a) ** 2 + (y - b) ** 2), a, b, rr) for j, (a, b, rr) in enumerate(spots) if j != i)
        if not near or near[0][0] > 260 ** 2:
            continue
        _, a, b, rr = near[0]
        d = math.hypot(a - x, b - y)
        ux, uy = (a - x) / d, (b - y) / d
        sx, sy = x + ux * (r + 6), y + uy * (r + 6)
        ex, ey = a - ux * (rr + 6), b - uy * (rr + 6)
        bow = rnd.uniform(0.15, 0.3) * d
        mx, my = (sx + ex) / 2 - uy * bow, (sy + ey) / 2 + ux * bow
        c.bezier(sx, _y(sy), mx, _y(my), mx, _y(my), ex, _y(ey))


def home_run(c: Canvas, rnd: random.Random, page: int, rooms: list[Room], key: AnswerKey) -> None:
    room = rnd.choice(rooms)
    x0 = room.x0 + 60
    y0 = (room.y0 + room.y1) / 2 + 30
    x1 = x0 + rnd.uniform(160, 380)
    y1 = y0 + rnd.uniform(-120, 120)
    path = [[round(x0, 1), round(y0, 1)], [round(x0, 1), round(y1, 1)], [round(x1, 1), round(y1, 1)]]
    c.setLineWidth(1.4)
    p = c.beginPath()
    p.moveTo(path[0][0], _y(path[0][1]))
    for px, py in path[1:]:
        p.lineTo(px, _y(py))
    c.drawPath(p, stroke=1, fill=0)
    # arrowhead
    ah = c.beginPath()
    ah.moveTo(x1, _y(y1))
    ah.lineTo(x1 - 10, _y(y1 - 4))
    ah.lineTo(x1 - 10, _y(y1 + 4))
    ah.close()
    c.drawPath(ah, fill=1, stroke=0)
    text(c, x1 + 6, y1 + 3, "TO LP-1", 6)
    pts = abs(y1 - y0) + abs(x1 - x0)
    key.runs.append({"page": page, "pathPt": path, "drawnPt": round(pts, 2), "lengthFt": round(pts * FT_PER_PT, 2)})


def notes(c: Canvas, rnd: random.Random, x: float, y: float) -> None:
    text(c, x, y, "GENERAL NOTES", 10, "Helvetica-Bold")
    lines = [
        "1. ALL RECEPTACLES IN WET LOCATIONS SHALL BE WP GFCI.",
        "2. COORDINATE DEVICE LOCATIONS WITH ARCHITECTURAL ELEVATIONS.",
        "3. JUNCTION BOXES ABOVE ACCESSIBLE CEILING SHALL BE LABELED.",
        "4. PROVIDE SEPARATE NEUTRAL FOR EACH BRANCH CIRCUIT.",
    ]
    for i, ln in enumerate(lines[: rnd.randint(2, 4)]):
        text(c, x, y + 16 + i * 12, ln, 7.5)


# ---------------------------------------------------------------------------------------------- scanning
def scan_page(pdf: bytes, page_index: int, rnd: random.Random, dpi: int = 200) -> tuple[bytes, float]:
    """Renders one page and degrades it like a scan: slight skew, blur, noise, JPEG. Returns (jpeg, skew_deg)."""
    import cv2
    import numpy as np
    import pypdfium2 as pdfium

    doc = pdfium.PdfDocument(pdf)
    img = doc[page_index].render(scale=dpi / 72, grayscale=True).to_numpy()
    doc.close()
    if img.ndim == 3:
        img = img[:, :, 0]
    skew = rnd.uniform(-0.35, 0.35)
    h, w = img.shape
    m = cv2.getRotationMatrix2D((w / 2, h / 2), -skew, 1.0)  # cv2: positive = counter-clockwise
    img = cv2.warpAffine(img, m, (w, h), borderValue=255)
    img = cv2.GaussianBlur(img, (3, 3), 0.8)
    noise = np.random.default_rng(rnd.randint(0, 2**31)).normal(0, 9, img.shape)
    img = np.clip(img.astype(np.float32) * 0.96 + 8 + noise, 0, 255).astype(np.uint8)
    ok, buf = cv2.imencode(".jpg", img, [cv2.IMWRITE_JPEG_QUALITY, 70])
    assert ok
    return buf.tobytes(), skew


def _skew_point(x: float, y: float, deg: float) -> tuple[float, float]:
    a = math.radians(deg)
    cx, cy = W / 2, H / 2
    dx, dy = x - cx, y - cy
    return cx + dx * math.cos(a) - dy * math.sin(a), cy + dx * math.sin(a) + dy * math.cos(a)


# ---------------------------------------------------------------------------------------------- the set
def make_set(seed: int, scanned: bool = False, legend_on_plan: Optional[bool] = None,
             n_types: Optional[int] = None, density: tuple[int, int] = (3, 14)) -> tuple[bytes, AnswerKey]:
    """Builds one plan set. Returns (pdf bytes, answer key)."""
    rnd = random.Random(seed)
    if legend_on_plan is None:
        legend_on_plan = rnd.random() < 0.4
    names = list(SYMBOLS)
    rnd.shuffle(names)
    k = n_types or rnd.randint(6, len(names))
    # Always keep at least one power and one lighting symbol.
    chosen = names[:k]
    if not any(SYMBOLS[n].sheet == "power" for n in chosen):
        chosen.append("duplex")
    if not any(SYMBOLS[n].sheet == "lighting" for n in chosen):
        chosen.append("troffer")
    types = [SYMBOLS[n] for n in sorted(chosen, key=list(SYMBOLS).index)]
    key = AnswerKey(seed=seed, scanned=scanned, legendOnPlan=legend_on_plan, legend=[], sheets=[])

    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=(W, H))
    page = 0
    plan_area = (DRAW[0] + 60, DRAW[1] + 80, DRAW[2] - (380 if legend_on_plan else 60), DRAW[3] - 80)

    if not legend_on_plan:
        page += 1
        border_and_title(c, "E-001", "ELECTRICAL SYMBOLS LEGEND", None)
        legend_table(c, rnd, 200, 200, types, "ELECTRICAL SYMBOLS LEGEND")
        notes(c, rnd, 800, 200)
        text(c, 800, 420, "ABBREVIATIONS", 10, "Helvetica-Bold")
        for i, ab in enumerate(["AFF  ABOVE FINISHED FLOOR", "EC  ELECTRICAL CONTRACTOR", "WP  WEATHERPROOF", "TYP  TYPICAL"]):
            text(c, 800, 440 + i * 12, ab, 7.5)
        key.sheets.append({"page": page, "sheetNumber": "E-001", "title": "ELECTRICAL SYMBOLS LEGEND", "type": "legend",
                           "scale": None, "ftPerPt": None, "scanned": False})
        for st in types:
            key.legend.append({"symbol": st.name, "description": st.description, "kind": st.kind, "page": page})
        c.showPage()

    plans = [("lighting", "E-101", "LIGHTING PLAN - LEVEL 1"), ("power", "E-201", "POWER PLAN - LEVEL 1")]
    plan_pages: list[int] = []
    for i, (which, number, title) in enumerate(plans):
        page += 1
        plan_pages.append(page)
        border_and_title(c, number, title, SCALE_TEXT)
        avoid: list[tuple[float, float, float, float]] = []
        if legend_on_plan and i == 0:
            lx = DRAW[2] - 330
            bottom = legend_table(c, rnd, lx, 140, types, "SYMBOL LEGEND")
            avoid.append((lx - 10, 120, lx + 310, bottom + 10))
            for st in types:
                key.legend.append({"symbol": st.name, "description": st.description, "kind": st.kind, "page": page})
        rooms = floor_plan(c, rnd, plan_area)
        text(c, plan_area[0], plan_area[3] + 40, title, 14, "Helvetica-Bold")
        text(c, plan_area[0], plan_area[3] + 56, f"SCALE: {SCALE_TEXT}", 8)
        here = [st for st in types if st.sheet == which]
        spots = place_devices(c, rnd, page, rooms, here, avoid, key, True, density)
        decoys = [DISTRACTORS["diffuser" if which == "lighting" else "smoke"]]
        if which == "lighting":
            decoys.append(DISTRACTORS["smoke"])
        place_devices(c, rnd, page, rooms, decoys, avoid, key, False, (0, 5))
        wires(c, rnd, spots)
        home_run(c, rnd, page, rooms, key)
        notes(c, rnd, plan_area[0] + 700, plan_area[3] + 30)
        key.sheets.append({"page": page, "sheetNumber": number, "title": title, "type": f"{which}_plan",
                           "scale": SCALE_TEXT, "ftPerPt": FT_PER_PT, "scanned": scanned})
        c.showPage()

    page += 1
    border_and_title(c, "E-601", "PANEL SCHEDULES", None)
    text(c, 200, 200, "PANEL LP-1  120/208V 3PH 4W  225A MLO", 10, "Helvetica-Bold")
    for i in range(12):
        text(c, 200, 230 + i * 14, f"{2 * i + 1:>2}  RECEPTACLES ROOM {101 + i}   20A 1P   1080 VA", 8)
    key.sheets.append({"page": page, "sheetNumber": "E-601", "title": "PANEL SCHEDULES", "type": "panel_schedule",
                       "scale": None, "ftPerPt": None, "scanned": False})
    c.showPage()
    c.save()
    pdf = buf.getvalue()

    if scanned:
        pdf = _rescan(pdf, plan_pages, rnd, key)
    return pdf, key


def _rescan(pdf: bytes, pages: list[int], rnd: random.Random, key: AnswerKey) -> bytes:
    """Replaces the plan pages with scanned images and moves the answer key with the skew."""
    import pypdfium2 as pdfium

    doc = pdfium.PdfDocument(pdf)
    n = len(doc)
    doc.close()
    scans: dict[int, bytes] = {}
    for p in pages:
        jpg, skew = scan_page(pdf, p - 1, rnd)
        scans[p] = jpg
        for pl in key.placed:
            if pl.page == p:
                pl.x, pl.y = (round(v, 2) for v in _skew_point(pl.x, pl.y, skew))
                bx0, by0, bx1, by1 = pl.bboxPt
                cx, cy = (bx0 + bx1) / 2, (by0 + by1) / 2
                nx, ny = _skew_point(cx, cy, skew)
                pl.bboxPt = [round(bx0 + nx - cx, 2), round(by0 + ny - cy, 2), round(bx1 + nx - cx, 2), round(by1 + ny - cy, 2)]
        for r in key.runs:
            if r["page"] == p:
                r["pathPt"] = [[round(v, 1) for v in _skew_point(x, y, skew)] for x, y in r["pathPt"]]
        for s in key.sheets:
            if s["page"] == p:
                s["scale"], s["ftPerPt"] = None, None  # no text layer left to read it from

    # Rebuild: vector pages copied by re-rendering would lose vectors, so draw a fresh PDF that keeps
    # vector pages as they were (imported via pdfium) and swaps in the scans.
    out = pdfium.PdfDocument.new()
    src = pdfium.PdfDocument(pdf)
    for i in range(n):
        if (i + 1) in scans:
            tmp = io.BytesIO()
            cc = canvas.Canvas(tmp, pagesize=(W, H))
            cc.drawImage(ImageReader(io.BytesIO(scans[i + 1])), 0, 0, W, H)
            cc.showPage()
            cc.save()
            one = pdfium.PdfDocument(tmp.getvalue())
            out.import_pages(one)
            one.close()
        else:
            out.import_pages(src, [i])
    res = io.BytesIO()
    out.save(res)
    out.close()
    src.close()
    return res.getvalue()


def main() -> None:
    import argparse
    from pathlib import Path

    ap = argparse.ArgumentParser(description="Write synthetic plan sets with answer keys.")
    ap.add_argument("--out", default="synthetic")
    ap.add_argument("--count", type=int, default=5)
    ap.add_argument("--seed", type=int, default=1)
    ap.add_argument("--scanned", action="store_true")
    a = ap.parse_args()
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    for s in range(a.seed, a.seed + a.count):
        pdf, key = make_set(s, scanned=a.scanned)
        stem = f"set_{s:04d}{'_scan' if a.scanned else ''}"
        (out / f"{stem}.pdf").write_bytes(pdf)
        (out / f"{stem}.json").write_text(key.to_json())
        print(stem, key.counts())


if __name__ == "__main__":
    main()
