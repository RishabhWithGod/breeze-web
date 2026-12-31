"""Draws a small synthetic electrical plan set with known symbol counts.

Coordinates below are top-left based (like the PDF readers report them);
`_y` flips them for reportlab, which draws from the bottom-left.
"""
from __future__ import annotations

import io

from reportlab.pdfgen import canvas

W, H = 2592, 1728  # ARCH D, 36 x 24 in

RECEPTACLES = [(300, 300, 0), (520, 300, 0), (740, 300, 0), (300, 520, 90), (960, 700, 0), (1200, 420, 90), (1500, 900, 0)]
GFCI = [(400, 1100, 0), (800, 1100, 0), (1300, 1250, 0)]
TROFFERS = [(350, 420, 0), (650, 420, 0), (950, 420, 0), (1250, 650, 90), (1550, 650, 0)]
JBOXES = [(600, 900, 0), (1000, 1000, 0), (1700, 1300, 0)]
RUN = [(300, 800), (300, 600), (700, 600)]  # 600 pt drawn


def _y(y: float) -> float:
    return H - y


def receptacle(c: canvas.Canvas, x: float, y: float, rot: int = 0) -> None:
    c.saveState()
    c.translate(x, _y(y))
    c.rotate(-rot)
    c.setLineWidth(1.2)
    c.circle(0, 0, 7)
    c.line(-3, -11, -3, 11)
    c.line(3, -11, 3, 11)
    c.restoreState()


def gfci(c: canvas.Canvas, x: float, y: float, rot: int = 0) -> None:
    receptacle(c, x, y, rot)
    c.setFont("Helvetica-Bold", 7)
    c.drawString(x + 10, _y(y) - 2.5, "GFI")


def troffer(c: canvas.Canvas, x: float, y: float, rot: int = 0) -> None:
    c.saveState()
    c.translate(x, _y(y))
    c.rotate(-rot)
    c.setLineWidth(1.2)
    c.rect(-16, -8, 32, 16)
    c.line(-16, -8, 16, 8)
    c.restoreState()


def jbox(c: canvas.Canvas, x: float, y: float, rot: int = 0) -> None:
    c.setLineWidth(1.2)
    c.rect(x - 7, _y(y) - 7, 14, 14)
    c.circle(x, _y(y), 3, fill=1)


def text(c: canvas.Canvas, x: float, y: float, s: str, size: float = 8, font: str = "Helvetica") -> None:
    c.setFont(font, size)
    c.drawString(x, _y(y), s)


def plan_page(c: canvas.Canvas) -> None:
    c.setLineWidth(3)
    c.rect(150, _y(1450), 1700, 1250)  # building outline
    c.setLineWidth(2)
    c.line(150, _y(760), 1850, _y(760))
    c.line(900, _y(200), 900, _y(760))
    text(c, 400, 250, "CLASSROOM 101", 10)
    text(c, 1100, 250, "CLASSROOM 102", 10)
    text(c, 700, 820, "CORRIDOR 100", 10)
    text(c, 1400, 1400, "SEE NOTE 3 FOR JUNCTION BOXES ABOVE CEILING", 8)

    for x, y, r in RECEPTACLES:
        receptacle(c, x, y, r)
    for x, y, r in GFCI:
        gfci(c, x, y, r)
    for x, y, r in TROFFERS:
        troffer(c, x, y, r)
    for x, y, r in JBOXES:
        jbox(c, x, y, r)
    text(c, 310, 290, "LP1-12", 6)

    c.setLineWidth(1)
    c.setDash(6, 3)
    p = c.beginPath()
    p.moveTo(RUN[0][0], _y(RUN[0][1]))
    for x, y in RUN[1:]:
        p.lineTo(x, _y(y))
    c.drawPath(p)
    c.setDash()

    # legend
    text(c, 1960, 110, "ELECTRICAL LEGEND", 12, "Helvetica-Bold")
    text(c, 1905, 135, "SYMBOL", 7)
    text(c, 1990, 135, "DESCRIPTION", 7)
    rows = [
        (receptacle, "DUPLEX RECEPTACLE, 20A, 125V, NEMA 5-20R"),
        (gfci, "GFCI DUPLEX RECEPTACLE, 20A"),
        (troffer, "2X4 LED TROFFER, TYPE A"),
        (jbox, "JUNCTION BOX, 4\" SQUARE"),
    ]
    for i, (fn, desc) in enumerate(rows):
        y = 170 + i * 40
        fn(c, 1935, y, 0)
        text(c, 1990, y + 3, desc, 8)

    # title block
    c.setLineWidth(2)
    c.rect(2300, _y(1700), 270, 1680)
    text(c, 2320, 1520, "POWER PLAN - LEVEL 1", 12, "Helvetica-Bold")
    text(c, 2320, 1545, "SCALE: 1/8\" = 1'-0\"", 9)
    text(c, 2380, 1640, "E-201", 28, "Helvetica-Bold")


def schedule_page(c: canvas.Canvas) -> None:
    text(c, 300, 200, "PANEL LP-1 SCHEDULE", 14, "Helvetica-Bold")
    for i, (ckt, desc, amps) in enumerate([(1, "RECEPTACLES CLASSROOM 101", 20), (3, "LIGHTING CLASSROOM 101", 20), (5, "RECEPTACLES CORRIDOR", 20)]):
        y = 240 + i * 18
        text(c, 300, y, str(ckt), 8)
        text(c, 340, y, desc, 8)
        text(c, 600, y, f"{amps}A", 8)
    c.setLineWidth(2)
    c.rect(2300, _y(1700), 270, 1680)
    text(c, 2320, 1520, "PANEL SCHEDULES", 12, "Helvetica-Bold")
    text(c, 2320, 1545, "SCALE: NTS", 9)
    text(c, 2380, 1640, "E-501", 28, "Helvetica-Bold")


def architectural_page(c: canvas.Canvas) -> None:
    """Another trade's sheet: the same outlet drawing on it must never be counted (and the sheet isn't read)."""
    for x, y, rot in RECEPTACLES:
        receptacle(c, x, y, rot)
    c.setLineWidth(2)
    c.rect(2300, _y(1700), 270, 1680)
    text(c, 2320, 1520, "FLOOR PLAN - LEVEL 1", 12, "Helvetica-Bold")
    text(c, 2320, 1545, "SCALE: 1/8\" = 1'-0\"", 9)
    text(c, 2380, 1640, "A-101", 28, "Helvetica-Bold")


def build(architectural: bool = False) -> bytes:
    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=(W, H))
    if architectural:
        architectural_page(c)
        c.showPage()
    plan_page(c)
    c.showPage()
    schedule_page(c)
    c.showPage()
    c.save()
    return buf.getvalue()


if __name__ == "__main__":
    import sys

    out = sys.argv[1] if len(sys.argv) > 1 else "fixture.pdf"
    with open(out, "wb") as f:
        f.write(build())
    print(out)
