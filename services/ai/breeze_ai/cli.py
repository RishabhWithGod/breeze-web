"""Run the AI on a local PDF without the database or Node, for testing.

  python -m breeze_ai.cli analyze plans.pdf --out result.json
  python -m breeze_ai.cli find-similar plans.pdf --page 3 --bbox 811,402,823,415
  python -m breeze_ai.cli overlay plans.pdf result.json --out marked/
  python -m breeze_ai.cli score result.json key.json          how close the AI was to a hand count
  python -m breeze_ai.cli score-pdf plans.pdf key.json        analyze, then score, in one go
"""
from __future__ import annotations

import argparse
import json
import logging
import tempfile
from pathlib import Path

import cv2

from .accuracy import read_key_csv, report, score, score_files, score_lines
from .config import Settings
from .llm import make_llm
from .pdfdoc import PdfDoc
from .pipeline import analyze, find_similar
from .storage import LocalStorage

COLORS = [(0, 120, 255), (0, 170, 0), (200, 0, 200), (0, 0, 220), (200, 120, 0), (120, 0, 120), (0, 140, 140)]


def _print(result) -> None:
    for s in getattr(result, "sheets", []):
        # a sheet with no plan views (cover, schedules only) has no scale
        sc = s.viewports[0].scale.text if s.viewports else None
        print(f"p{s.page:<3} {s.sheetNumber or '?':<8} {s.type:<15} {'counted' if s.counted else '':<8} scale: {sc or '-'}  {s.title or ''}")
    print()
    for l in result.lines:
        extra = f" (+{l.excludedQty} not counted: demo, enlarged or outside the plan)" if l.excludedQty else ""
        print(f"{l.aiQty:>5}  {l.kind:<11} {l.confidence:.2f}  {l.name}{extra}")
    for w in result.warnings:
        print(f"  ! {w.code}{f' p{w.page}' if w.page else ''}: {w.message}")
    print(f"\n{result.stats.ms} ms, {result.stats.llmCalls} the AI calls")


def overlay(pdf: Path, result_path: Path, out_dir: Path, dpi: int = 100) -> None:
    """Draws every found item on the page images so a person can check them by eye."""
    res = json.loads(result_path.read_text())
    out_dir.mkdir(parents=True, exist_ok=True)
    k = dpi / 72.0
    names = sorted({i["name"] for i in res["items"]})
    color = {n: COLORS[i % len(COLORS)] for i, n in enumerate(names)}
    with PdfDoc(pdf.read_bytes()) as doc:
        for page in doc.pages:
            its = [i for i in res["items"] if i["page"] == page.number]
            if not its:
                continue
            img = cv2.cvtColor(page.render_gray(dpi), cv2.COLOR_GRAY2BGR)
            for i in its:
                x0, y0, x1, y1 = (int(v * k) for v in i["bboxPt"])
                c = color[i["name"]] if i["confidence"] >= 0.6 else (0, 0, 255)
                cv2.rectangle(img, (x0 - 3, y0 - 3), (x1 + 3, y1 + 3), c, 2)
            y = 30
            for n in names:
                cnt = sum(1 for i in its if i["name"] == n)
                if cnt:
                    cv2.putText(img, f"{cnt} x {n[:60]}", (20, y), cv2.FONT_HERSHEY_SIMPLEX, 0.7, color[n], 2)
                    y += 28
            out = out_dir / f"p{page.number}.png"
            cv2.imwrite(str(out), img)
            print(out)


def main() -> None:
    logging.basicConfig(level=logging.WARNING)
    ap = argparse.ArgumentParser(prog="breeze_ai.cli")
    sub = ap.add_subparsers(dest="cmd", required=True)
    a = sub.add_parser("analyze")
    a.add_argument("pdf", type=Path)
    a.add_argument("--out", type=Path)
    a.add_argument("--no-llm", action="store_true")
    f = sub.add_parser("find-similar")
    f.add_argument("pdf", type=Path)
    f.add_argument("--page", type=int, required=True)
    f.add_argument("--bbox", required=True, help="x0,y0,x1,y1 in PDF points")
    f.add_argument("--kind", default="other")
    f.add_argument("--out", type=Path)
    sc = sub.add_parser("score", help="compare a result JSON with a hand-count answer key")
    sc.add_argument("result", type=Path)
    sc.add_argument("key", type=Path)
    sc.add_argument("--json", action="store_true", help="print the score as JSON")
    sp = sub.add_parser("score-pdf", help="analyze a PDF and score it against an answer key")
    sp.add_argument("pdf", type=Path)
    sp.add_argument("key", type=Path)
    sp.add_argument("--no-llm", action="store_true")
    sp.add_argument("--out", type=Path)
    sp.add_argument("--json", action="store_true")
    o = sub.add_parser("overlay")
    o.add_argument("pdf", type=Path)
    o.add_argument("result", type=Path)
    o.add_argument("--out", type=Path, default=Path("overlay"))
    args = ap.parse_args()

    if args.cmd == "overlay":
        overlay(args.pdf, args.result, args.out)
        return
    if args.cmd == "score" and str(args.key).lower().endswith(".csv"):
        res = score_lines(json.loads(args.result.read_text()), read_key_csv(str(args.key)))
        if args.json:
            print(json.dumps(res, indent=2))
        else:
            for r in res["rows"]:
                print(f"  {'   ' if r['scored'] else '(-)'} {r['item'][:44]:<44} key {r['key']:>5}  found {r['found']:>5}  {r['score'] * 100:5.0f}%")
            print(f"  score {res['score'] * 100:.1f}% over {res['keyItems']} counted items" if res["score"] is not None else "  nothing scored")
        return
    if args.cmd == "score":
        sco = score_files(str(args.result), str(args.key))
        print(json.dumps(sco.as_dict(), indent=2) if args.json else report(sco))
        raise SystemExit(0 if not sco.missed_quiet else 1)
    s = Settings.from_env()
    store = LocalStorage(tempfile.mkdtemp(prefix="breeze-ai-"))
    data = args.pdf.read_bytes()
    if args.cmd in ("analyze", "score-pdf"):
        llm = None if args.no_llm else make_llm(s.ai_provider, s.ai_job_cap_usd)
        r = analyze(data, "local", "local", store, llm, match_dpi=s.match_dpi, render_dpi=s.render_dpi, threshold=s.match_threshold, look=s.plan_look)
    else:
        bbox = [float(v) for v in args.bbox.split(",")]
        r = find_similar(data, "local", "local", store, page=args.page, bbox_pt=bbox, kind=args.kind,
                         match_dpi=s.match_dpi, threshold=s.match_threshold)
    if args.cmd == "score-pdf":
        result = json.loads(r.model_dump_json())
        sco = score(result, json.loads(args.key.read_text()))
        print(json.dumps(sco.as_dict(), indent=2) if args.json else report(sco))
        if args.out:
            args.out.write_text(r.model_dump_json(indent=2))
        raise SystemExit(0 if not sco.missed_quiet else 1)
    if args.out:
        args.out.write_text(r.model_dump_json(indent=2))
    _print(r)
    if args.out:
        print(f"wrote {args.out}")


if __name__ == "__main__":
    main()
