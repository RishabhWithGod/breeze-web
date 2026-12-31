"""Scores a custom AI result against an answer key (Breeze's estimate), the way the 99% target is measured.

Answer key: a CSV with columns
  item    the estimate's line ("Duplex receptacle")
  count   the estimate's count
  match   a regular expression on the AI's line names that belong to this item ("DUPLEX|std_duplex");
          several AI lines can add up to one item
  pages   optional: only AI marks on these pages count ("8-10" or "8,9,10")
  scored  optional: "no" keeps the line visible but out of the score (an allowance, a substitution, a per-foot item)
  note    optional

Item score = 1 - |AI - estimate| / estimate, never below 0: an over-count is an error just like a miss.
Set score = item scores weighted by the estimate's counts.

  python -m breeze_custom.score <result.json> <key.csv> [<result.json> <key.csv> ...]
"""
from __future__ import annotations

import csv
import json
import re
import sys
from dataclasses import dataclass
from typing import Any, Optional


@dataclass
class KeyLine:
    item: str
    count: float
    match: re.Pattern
    pages: Optional[set[int]]
    scored: bool
    note: str


@dataclass
class ItemScore:
    item: str
    expected: float
    found: int
    score: float
    scored: bool
    note: str


def _pages(s: str) -> Optional[set[int]]:
    s = (s or "").strip()
    if not s:
        return None
    out: set[int] = set()
    for part in s.split(","):
        if "-" in part:
            a, b = part.split("-", 1)
            out.update(range(int(a), int(b) + 1))
        elif part.strip():
            out.add(int(part))
    return out


def read_key(path: str) -> list[KeyLine]:
    with open(path, newline="", encoding="utf-8-sig") as f:
        rows = list(csv.DictReader(f))
    return [KeyLine(r["item"].strip(), float(r["count"]), re.compile(r["match"], re.I), _pages(r.get("pages", "")),
                    (r.get("scored") or "yes").strip().lower() not in ("no", "n", "false", "0"), (r.get("note") or "").strip())
            for r in rows if (r.get("item") or "").strip()]


def item_score(expected: float, found: int) -> float:
    if expected <= 0:
        return 1.0 if found == 0 else 0.0
    return max(0.0, 1.0 - abs(found - expected) / expected)


def score(result: dict[str, Any], key: list[KeyLine]) -> tuple[list[ItemScore], float]:
    # Same as the takeoff's quantities: enlarged plans repeat part of a floor plan, so their marks aren't counted.
    items = [i for i in result.get("items", []) if not i.get("excluded") and i.get("sheetType") != "enlarged_plan"]
    out = []
    for k in key:
        found = sum(1 for i in items if k.match.search(i.get("name") or "") or k.match.search(i.get("symbolId") or ""))
        if k.pages is not None:
            found = sum(1 for i in items if (k.match.search(i.get("name") or "") or k.match.search(i.get("symbolId") or ""))
                        and i.get("page") in k.pages)
        out.append(ItemScore(k.item, k.count, found, item_score(k.count, found), k.scored, k.note))
    weighted = [s for s in out if s.scored and s.expected > 0]
    total = sum(s.expected for s in weighted)
    overall = sum(s.score * s.expected for s in weighted) / total if total else 0.0
    return out, overall


def report(name: str, scores: list[ItemScore], overall: float) -> str:
    lines = [f"## {name}: {overall:.1%}", "", "| Item | Estimate | AI | Score |", "|---|---:|---:|---:|"]
    for s in sorted(scores, key=lambda s: (not s.scored, s.score)):
        sc = f"{s.score:.0%}" if s.scored else f"not scored{': ' + s.note if s.note else ''}"
        lines.append(f"| {s.item} | {s.expected:g} | {s.found} | {sc} |")
    return "\n".join(lines)


def main(argv: list[str]) -> int:
    if len(argv) < 2 or len(argv) % 2:
        print(__doc__)
        return 2
    totals = []
    for res_path, key_path in zip(argv[0::2], argv[1::2]):
        with open(res_path, encoding="utf-8") as f:
            res = json.load(f)
        scores, overall = score(res, read_key(key_path))
        totals.append(overall)
        print(report(key_path.rsplit("/", 1)[-1].removesuffix(".csv"), scores, overall))
        print()
    if len(totals) > 1:
        print(f"Lowest set: {min(totals):.1%}; mean {sum(totals) / len(totals):.1%}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
