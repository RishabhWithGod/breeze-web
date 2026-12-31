"""Exports training data for the next step: a trained symbol detector.

Writes page tiles plus YOLO-format box labels (class cx cy w h, all 0..1) from synthetic sets, where every box is
known. Checked marks from the review app (GET /api/jobs/<id>/labels) can be added with --labels later; that's
how real drawings join the training set.

    python -m breeze_custom.dataset --out dataset --sets 200 --scanned-share 0.3
"""
from __future__ import annotations

import argparse
import json
import random
from pathlib import Path

import cv2

from .pdfdoc import PdfDoc
from .synth import DISTRACTORS, SYMBOLS, make_set

CLASSES = list(SYMBOLS) + list(DISTRACTORS)  # distractors are labeled too, so the detector learns to tell them apart


def tiles(w: int, h: int, size: int, overlap: int):
    step = size - overlap
    for y in range(0, max(1, h - overlap), step):
        for x in range(0, max(1, w - overlap), step):
            yield x, y, min(size, w - x), min(size, h - y)


def export(out: Path, sets: int, seed: int, scanned_share: float, dpi: int = 150, size: int = 1024) -> dict:
    rnd = random.Random(seed)
    (out / "images").mkdir(parents=True, exist_ok=True)
    (out / "labels").mkdir(parents=True, exist_ok=True)
    k = dpi / 72.0
    n_tiles = n_boxes = 0
    for s in range(seed, seed + sets):
        scanned = rnd.random() < scanned_share
        pdf, key = make_set(s, scanned=scanned, legend_on_plan=False if scanned else None)
        doc = PdfDoc(pdf)
        try:
            for sheet in key.sheets:
                if not sheet["type"].endswith("_plan"):
                    continue
                img = doc.pages[sheet["page"] - 1].render_gray(dpi)
                boxes = [p for p in key.placed if p.page == sheet["page"]]
                H, W = img.shape
                for x, y, w, h in tiles(W, H, size, 128):
                    lines = []
                    for b in boxes:
                        x0, y0, x1, y1 = (v * k for v in b.bboxPt)
                        cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
                        if not (x <= cx < x + w and y <= cy < y + h):
                            continue
                        x0, x1 = max(x0, x), min(x1, x + w)
                        y0, y1 = max(y0, y), min(y1, y + h)
                        lines.append(f"{CLASSES.index(b.symbol)} {((x0 + x1) / 2 - x) / w:.6f} {((y0 + y1) / 2 - y) / h:.6f} "
                                     f"{(x1 - x0) / w:.6f} {(y1 - y0) / h:.6f}")
                    if not lines and rnd.random() > 0.15:  # keep a few empty tiles as negatives
                        continue
                    name = f"s{s:05d}_p{sheet['page']}_{x}_{y}"
                    cv2.imwrite(str(out / "images" / f"{name}.png"), img[y:y + h, x:x + w])
                    (out / "labels" / f"{name}.txt").write_text("\n".join(lines))
                    n_tiles += 1
                    n_boxes += len(lines)
        finally:
            doc.close()
    meta = {"classes": CLASSES, "tiles": n_tiles, "boxes": n_boxes, "dpi": dpi, "tileSize": size}
    (out / "classes.json").write_text(json.dumps(meta, indent=1))
    return meta


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="dataset")
    ap.add_argument("--sets", type=int, default=50)
    ap.add_argument("--seed", type=int, default=10000)
    ap.add_argument("--scanned-share", type=float, default=0.3)
    a = ap.parse_args()
    print(json.dumps(export(Path(a.out), a.sets, a.seed, a.scanned_share), indent=1))


if __name__ == "__main__":
    main()
