"""Run length from points the estimator clicked, snapped onto the drawn lines."""
from __future__ import annotations

import math

Seg = tuple[float, float, float, float]


def snap_point(x: float, y: float, segs: list[Seg], tol: float) -> tuple[float, float, bool]:
    """Nearest segment end within tol wins; otherwise the nearest point on a segment; otherwise unchanged."""
    best_end, best_end_d = None, tol
    best_on, best_on_d = None, tol
    for x0, y0, x1, y1 in segs:
        for ex, ey in ((x0, y0), (x1, y1)):
            d = math.hypot(ex - x, ey - y)
            if d <= best_end_d:
                best_end, best_end_d = (ex, ey), d
        dx, dy = x1 - x0, y1 - y0
        L2 = dx * dx + dy * dy
        if L2 == 0:
            continue
        t = max(0.0, min(1.0, ((x - x0) * dx + (y - y0) * dy) / L2))
        px, py = x0 + t * dx, y0 + t * dy
        d = math.hypot(px - x, py - y)
        if d < best_on_d:
            best_on, best_on_d = (px, py), d
    if best_end is not None:
        return best_end[0], best_end[1], True
    if best_on is not None:
        return best_on[0], best_on[1], True
    return x, y, False


def polyline_length(pts: list[tuple[float, float]]) -> float:
    return sum(math.hypot(b[0] - a[0], b[1] - a[1]) for a, b in zip(pts, pts[1:]))


def measure(points: list[list[float]], segs: list[Seg], ft_per_pt: float, snap: bool = True, tol: float = 6.0,
            extra_ft: float = 0.0, waste_pct: float = 0.0) -> dict:
    snapped, n = [], 0
    for x, y in points:
        if snap:
            sx, sy, ok = snap_point(x, y, segs, tol)
            n += ok
        else:
            sx, sy = x, y
        snapped.append((sx, sy))
    drawn = polyline_length(snapped) * ft_per_pt
    total = (drawn + extra_ft) * (1 + waste_pct / 100.0)
    return {"drawnFt": round(drawn, 2), "lengthFt": round(total, 2),
            "snappedPt": [[round(x, 2), round(y, 2)] for x, y in snapped], "snappedCount": n}
