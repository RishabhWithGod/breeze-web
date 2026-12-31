"""Scores a takeoff result against a hand count, so accuracy is a number and not a feeling.

An answer key is small JSON written by whoever counted the drawing by hand:

    {
      "name": "Sunbury Elementary E-series",
      "note": "counted by Matt, 2026-11-20",
      "counts": {"receptacle": 42, "gfci": 6, "troffer": 58, "junction": 9},
      "perSheet": {"E-101": {"receptacle": 20}},      # optional, by sheet number
      "tolerance": {"troffer": 1}                      # optional, per kind: counts within this are a match
    }

Scoring compares counts by item kind, which is what an estimator checks and what the price list prices.
For every kind it reports what the AI found, what the key says, the difference, and whether the AI flagged
the line for review. Two summary numbers come out:

  accuracy   1 - (total counting error / total in the key), floored at 0
  caught     of the kinds the AI got wrong, the share it had already flagged for review (low confidence)

A kind the AI got wrong but flagged costs the estimator a check. A kind it got wrong and was confident
about is the one that reaches a customer, so `missedQuiet` lists those on their own.

Nothing here calls the AI or touches the database: it reads a result JSON and a key JSON.
Run it with `python -m breeze_ai.cli score result.json key.json`.
"""
from __future__ import annotations

import csv
import json
import re
from dataclasses import dataclass, field
from typing import Any

FLAG_BELOW = 0.9  # a line under this confidence is flagged for review in the app


@dataclass
class KindScore:
    kind: str
    found: int
    expected: int
    flagged: bool
    confidence: float

    @property
    def diff(self) -> int:
        return self.found - self.expected

    def ok(self, tolerance: int = 0) -> bool:
        return abs(self.diff) <= tolerance


@dataclass
class Score:
    name: str
    kinds: list[KindScore] = field(default_factory=list)
    sheets: list[dict[str, Any]] = field(default_factory=list)
    accuracy: float = 0.0
    caught: float | None = None
    missed_quiet: list[str] = field(default_factory=list)
    extra_kinds: list[str] = field(default_factory=list)
    missing_kinds: list[str] = field(default_factory=list)

    def as_dict(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "accuracy": round(self.accuracy, 4),
            "caught": None if self.caught is None else round(self.caught, 4),
            "missedQuiet": self.missed_quiet,
            "extraKinds": self.extra_kinds,
            "missingKinds": self.missing_kinds,
            "kinds": [
                {"kind": k.kind, "found": k.found, "expected": k.expected, "diff": k.diff, "flagged": k.flagged, "confidence": round(k.confidence, 3)}
                for k in self.kinds
            ],
            "sheets": self.sheets,
        }


def counts_by_kind(result: dict) -> dict[str, int]:
    """What the AI says it found, by item kind: the takeoff lines, which is what the estimator prices."""
    out: dict[str, int] = {}
    for line in result.get("lines", []):
        kind = line.get("kind") or "other"
        out[kind] = out.get(kind, 0) + int(line.get("aiQty") or 0)
    return out


def _confidence_by_kind(result: dict) -> dict[str, float]:
    """The lowest confidence of any line of that kind: one shaky line means the kind needs a look."""
    out: dict[str, float] = {}
    for line in result.get("lines", []):
        kind = line.get("kind") or "other"
        c = float(line.get("confidence") or 0)
        out[kind] = min(out.get(kind, 1.0), c)
    return out


def counts_per_sheet(result: dict) -> dict[str, dict[str, int]]:
    """Kept items per sheet number, for keys that cover one sheet rather than the whole set."""
    sheet = {s.get("page"): (s.get("sheetNumber") or f"p{s.get('page')}") for s in result.get("sheets", [])}
    out: dict[str, dict[str, int]] = {}
    for item in result.get("items", []):
        if item.get("excluded"):
            continue
        name = sheet.get(item.get("page")) or f"p{item.get('page')}"
        row = out.setdefault(name, {})
        kind = item.get("kind") or "other"
        row[kind] = row.get(kind, 0) + 1
    return out


def score(result: dict, key: dict) -> Score:
    """Compares one result with one answer key."""
    expected: dict[str, int] = {k: int(v) for k, v in (key.get("counts") or {}).items()}
    if not expected:
        raise ValueError('The answer key needs a "counts" object, e.g. {"counts": {"receptacle": 42}}')
    found = counts_by_kind(result)
    conf = _confidence_by_kind(result)
    tolerance: dict[str, int] = {k: int(v) for k, v in (key.get("tolerance") or {}).items()}
    s = Score(name=str(key.get("name") or "answer key"))

    for kind in sorted(set(expected) | set(found)):
        ks = KindScore(kind=kind, found=found.get(kind, 0), expected=expected.get(kind, 0),
                       flagged=conf.get(kind, 1.0) < FLAG_BELOW, confidence=conf.get(kind, 0.0))
        s.kinds.append(ks)
        if kind not in expected:
            s.extra_kinds.append(kind)
        elif kind not in found:
            s.missing_kinds.append(kind)

    total_expected = sum(expected.values())
    error = sum(abs(k.diff) for k in s.kinds)
    s.accuracy = max(0.0, 1.0 - error / total_expected) if total_expected else (1.0 if not error else 0.0)

    wrong = [k for k in s.kinds if not k.ok(tolerance.get(k.kind, 0))]
    s.caught = (sum(1 for k in wrong if k.flagged) / len(wrong)) if wrong else None
    s.missed_quiet = [k.kind for k in wrong if not k.flagged]

    per_key = key.get("perSheet") or {}
    if per_key:
        per_found = counts_per_sheet(result)
        for sheet_name, kinds in per_key.items():
            got = per_found.get(sheet_name, {})
            s.sheets.append({
                "sheet": sheet_name,
                "kinds": [{"kind": k, "found": int(got.get(k, 0)), "expected": int(v), "diff": int(got.get(k, 0)) - int(v)} for k, v in kinds.items()],
                "seen": sheet_name in per_found,
            })
    return s


def report(s: Score) -> str:
    """The same score as lines of text, for the terminal and for CI output."""
    out = [f"{s.name}", f"  accuracy {s.accuracy * 100:.1f}%" + ("" if s.caught is None else f", flagged {s.caught * 100:.0f}% of its misses")]
    for k in s.kinds:
        mark = "ok " if k.diff == 0 else ("!! " if not k.flagged else " ? ")
        out.append(f"  {mark}{k.kind:<14} found {k.found:>5}  key {k.expected:>5}  {k.diff:+d}" + ("  (flagged for review)" if k.flagged else ""))
    if s.missed_quiet:
        out.append(f"  WRONG AND CONFIDENT: {', '.join(s.missed_quiet)} — these reach the estimate without a warning")
    for sheet in s.sheets:
        if not sheet["seen"]:
            out.append(f"  sheet {sheet['sheet']}: not in the result")
            continue
        bad = [f"{k['kind']} {k['diff']:+d}" for k in sheet["kinds"] if k["diff"]]
        out.append(f"  sheet {sheet['sheet']}: " + ("matches the key" if not bad else ", ".join(bad)))
    return "\n".join(out)


def _line_name(name: str) -> str:
    """Line names as the keys spell them: "Light fixture type P1: ..." is matched as "Type P1: ..."."""
    return re.sub(r"^Light fixture type ", "Type ", name or "")


def score_lines(result: dict, rows: list[dict]) -> dict[str, Any]:
    """Scores against a line-by-line key (CSV: item, count, match, scored). `match` is a regular expression
    tried against each takeoff line's name; the matching lines' counts are added. Rows with scored = no
    are reported but left out of the score (their key is uncertain, e.g. from an earlier revision).

    Strict: a miss and an over-count both cost (12 found for 10 scores 80%). The set's score weights each row
    by its count in the key."""
    lines = result.get("lines", [])
    out, num, den = [], 0.0, 0
    for row in rows:
        want = int(row.get("count") or 0)
        pat = (row.get("match") or "").strip()
        if not pat or want <= 0:
            continue
        rx = re.compile(pat, re.I)
        got = sum(int(l.get("aiQty") or 0) for l in lines if rx.search(_line_name(l.get("name", ""))))
        scored = str(row.get("scored") or "").strip().lower() not in ("no", "n", "false", "0")
        part = max(0.0, 1 - abs(got - want) / want)
        if scored:
            num += part * want
            den += want
        out.append({"item": row.get("item"), "key": want, "found": got, "score": round(part, 3), "scored": scored})
    return {"rows": out, "score": round(num / den, 4) if den else None, "keyItems": den}


def read_key_csv(path: str) -> list[dict]:
    with open(path, encoding="utf-8-sig", newline="") as f:
        return list(csv.DictReader(f))


def score_files(result_path: str, key_path: str) -> Score:
    with open(result_path, encoding="utf-8") as f:
        result = json.load(f)
    with open(key_path, encoding="utf-8") as f:
        key = json.load(f)
    return score(result, key)
