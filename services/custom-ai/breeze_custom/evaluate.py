"""Scores the engine against synthetic sets with known answers.

A predicted mark is correct when it sits on a placed symbol of the same type (centres within 10 pt). Per symbol
type we report how many were placed, found, missed and wrongly added, plus precision and recall.

    python -m breeze_custom.evaluate --sets 20            # vector sets
    python -m breeze_custom.evaluate --sets 10 --scanned  # scanned plan sheets
"""
from __future__ import annotations

import argparse
import json
import time
from dataclasses import dataclass, field

from . import schema as S
from .engine import Options, analyze_bytes
from .synth import SYMBOLS, AnswerKey, make_set

DESC_TO_SYMBOL = {st.description.upper(): name for name, st in SYMBOLS.items()}


@dataclass
class Tally:
    placed: int = 0
    found: int = 0
    missed: int = 0
    extra: int = 0

    @property
    def precision(self) -> float:
        return self.found / (self.found + self.extra) if self.found + self.extra else 1.0

    @property
    def recall(self) -> float:
        return self.found / self.placed if self.placed else 1.0


@dataclass
class SetScore:
    seed: int
    scanned: bool
    per_type: dict[str, Tally] = field(default_factory=dict)
    legend_ok: bool = True
    ms: int = 0
    mistakes: list[dict] = field(default_factory=list)

    @property
    def exact(self) -> bool:
        return all(t.missed == 0 and t.extra == 0 for t in self.per_type.values())


def symbol_of(item: S.Item) -> str:
    return DESC_TO_SYMBOL.get(item.name.upper(), "?" + item.name)


def score(result: S.AnalyzeResult, key: AnswerKey, tol: float = 10.0) -> SetScore:
    sc = SetScore(key.seed, key.scanned, ms=result.stats.ms)
    want = {l["symbol"] for l in key.legend}
    got = {DESC_TO_SYMBOL.get(l.text.upper()) for l in result.legend}
    sc.legend_ok = want <= got
    truth = [p for p in key.placed if p.counted]
    used: set[int] = set()
    for p in truth:
        sc.per_type.setdefault(p.symbol, Tally()).placed += 1
    for it in result.items:
        sym = symbol_of(it)
        cx, cy = (it.bboxPt[0] + it.bboxPt[2]) / 2, (it.bboxPt[1] + it.bboxPt[3]) / 2
        hit = None
        for i, p in enumerate(truth):
            if i in used or p.page != it.page or p.symbol != sym:
                continue
            tx, ty = (p.bboxPt[0] + p.bboxPt[2]) / 2, (p.bboxPt[1] + p.bboxPt[3]) / 2
            if abs(tx - cx) <= tol and abs(ty - cy) <= tol:
                hit = i
                break
        t = sc.per_type.setdefault(sym, Tally())
        if hit is None:
            t.extra += 1
            near = [p for p in key.placed if p.page == it.page and abs((p.bboxPt[0] + p.bboxPt[2]) / 2 - cx) <= tol
                    and abs((p.bboxPt[1] + p.bboxPt[3]) / 2 - cy) <= tol]
            sc.mistakes.append({"type": "extra", "symbol": sym, "page": it.page, "bboxPt": it.bboxPt,
                                "actually": near[0].symbol if near else "nothing", "confidence": it.confidence})
        else:
            used.add(hit)
            t.found += 1
    for i, p in enumerate(truth):
        if i not in used:
            sc.per_type[p.symbol].missed += 1
            sc.mistakes.append({"type": "missed", "symbol": p.symbol, "page": p.page, "bboxPt": p.bboxPt})
    return sc


def run(seeds: list[int], scanned: bool, options: Options | None = None, verbose: bool = True) -> list[SetScore]:
    out = []
    for s in seeds:
        # A legend on a scanned sheet can't be read without OCR (not built yet), so scanned runs keep the legend
        # on its own CAD sheet: a common real mix (legend sheet from CAD, plans scanned after markup).
        pdf, key = make_set(s, scanned=scanned, legend_on_plan=False if scanned else None)
        res = analyze_bytes(pdf, options)
        sc = score(res, key)
        out.append(sc)
        if verbose:
            miss = sum(t.missed for t in sc.per_type.values())
            extra = sum(t.extra for t in sc.per_type.values())
            placed = sum(t.placed for t in sc.per_type.values())
            print(f"set {s:4d}{' scan' if scanned else '     '}  placed {placed:3d}  missed {miss:2d}  extra {extra:2d}  "
                  f"legend {'ok' if sc.legend_ok else 'INCOMPLETE'}  {sc.ms / 1000:.1f}s  {'EXACT' if sc.exact else ''}")
    return out


def summary(scores: list[SetScore]) -> dict:
    tot: dict[str, Tally] = {}
    for sc in scores:
        for k, t in sc.per_type.items():
            a = tot.setdefault(k, Tally())
            a.placed += t.placed
            a.found += t.found
            a.missed += t.missed
            a.extra += t.extra
    all_t = Tally(sum(t.placed for t in tot.values()), sum(t.found for t in tot.values()),
                  sum(t.missed for t in tot.values()), sum(t.extra for t in tot.values()))
    return {
        "sets": len(scores),
        "exactSets": sum(1 for s in scores if s.exact),
        "legendsRead": sum(1 for s in scores if s.legend_ok),
        "overall": {"placed": all_t.placed, "found": all_t.found, "missed": all_t.missed, "extra": all_t.extra,
                    "precision": round(all_t.precision, 4), "recall": round(all_t.recall, 4)},
        "perType": {k: {"placed": t.placed, "found": t.found, "missed": t.missed, "extra": t.extra,
                        "precision": round(t.precision, 4), "recall": round(t.recall, 4)} for k, t in sorted(tot.items())},
        "avgSeconds": round(sum(s.ms for s in scores) / max(1, len(scores)) / 1000, 2),
    }


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--sets", type=int, default=10)
    ap.add_argument("--seed", type=int, default=1000)
    ap.add_argument("--scanned", action="store_true")
    ap.add_argument("--json", help="write the summary here")
    ap.add_argument("--mistakes", action="store_true", help="print every miss and false mark")
    a = ap.parse_args()
    t0 = time.time()
    scores = run(list(range(a.seed, a.seed + a.sets)), a.scanned)
    summ = summary(scores)
    print(json.dumps(summ, indent=1))
    if a.mistakes:
        for s in scores:
            for m in s.mistakes:
                print(s.seed, m)
    if a.json:
        with open(a.json, "w") as f:
            json.dump(summ, f, indent=1)
    print(f"total {time.time() - t0:.0f}s")


if __name__ == "__main__":
    main()
