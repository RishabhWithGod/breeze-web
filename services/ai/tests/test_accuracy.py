"""Accuracy scoring: against the test drawing, whose counts are known, and against made-up results.

The test drawing is synthetic, so a perfect score here only proves the harness is right. Real numbers need
real drawing sets with hand counts; the same harness scores those (`python -m breeze_ai.cli score-pdf`).
"""
from __future__ import annotations

import json

import pytest

from breeze_ai.accuracy import counts_by_kind, counts_per_sheet, report, score
from breeze_ai.pipeline import analyze
from breeze_ai.storage import LocalStorage
from tests import make_fixture as fx


@pytest.fixture
def result(plan_pdf, tmp_path) -> dict:
    r = analyze(plan_pdf, "j1", "t1", LocalStorage(tmp_path), None)
    return json.loads(r.model_dump_json())


KEY = {
    "name": "test drawing",
    "counts": {"receptacle": len(fx.RECEPTACLES), "gfci": len(fx.GFCI), "troffer": len(fx.TROFFERS), "junction": len(fx.JBOXES)},
}


def test_scores_the_test_drawing_exactly(result):
    s = score(result, KEY)
    assert s.accuracy == 1.0
    assert s.missed_quiet == [] and s.extra_kinds == [] and s.missing_kinds == []
    assert s.caught is None  # nothing wrong, so nothing to catch
    assert all(k.diff == 0 for k in s.kinds)
    assert "accuracy 100.0%" in report(s)


def test_counts_come_from_the_lines_and_the_items(result):
    assert counts_by_kind(result) == KEY["counts"]
    per = counts_per_sheet(result)
    sheet = next(iter(per))
    assert per[sheet]["receptacle"] == len(fx.RECEPTACLES)


def test_per_sheet_key_is_checked(result):
    sheet = next(iter(counts_per_sheet(result)))
    s = score(result, {**KEY, "perSheet": {sheet: {"receptacle": len(fx.RECEPTACLES)}, "E-999": {"troffer": 3}}})
    rows = {x["sheet"]: x for x in s.sheets}
    assert rows[sheet]["kinds"][0]["diff"] == 0
    assert rows["E-999"]["seen"] is False
    assert "not in the result" in report(s)


def test_a_miscount_lowers_accuracy_and_is_marked_quiet_when_confident():
    # One confident line that is 5 short of the hand count: 5 of 25 wrong, and nothing warned the estimator.
    made_up = {"lines": [{"kind": "receptacle", "aiQty": 20, "confidence": 0.95}], "items": [], "sheets": []}
    s = score(made_up, {"counts": {"receptacle": 25}})
    assert s.accuracy == pytest.approx(0.8)
    assert s.missed_quiet == ["receptacle"] and s.caught == 0.0
    assert "WRONG AND CONFIDENT" in report(s)


def test_a_flagged_miscount_counts_as_caught():
    made_up = {"lines": [{"kind": "troffer", "aiQty": 9, "confidence": 0.55}], "items": [], "sheets": []}
    s = score(made_up, {"counts": {"troffer": 10}})
    assert s.caught == 1.0 and s.missed_quiet == []
    assert "flagged for review" in report(s)


def test_tolerance_and_extra_or_missing_kinds():
    made_up = {"lines": [{"kind": "troffer", "aiQty": 11, "confidence": 0.99}, {"kind": "exit_sign", "aiQty": 2, "confidence": 0.99}], "items": [], "sheets": []}
    s = score(made_up, {"counts": {"troffer": 10, "junction": 4}, "tolerance": {"troffer": 1}})
    assert s.extra_kinds == ["exit_sign"] and s.missing_kinds == ["junction"]
    assert s.missed_quiet == ["exit_sign", "junction"]  # the troffer line is inside its tolerance
    assert s.accuracy == pytest.approx(1 - (1 + 2 + 4) / 14)


def test_a_key_without_counts_is_refused():
    with pytest.raises(ValueError, match="counts"):
        score({"lines": []}, {"name": "empty"})


def test_line_by_line_key_scores_strictly_and_skips_unsure_rows():
    from breeze_ai.accuracy import score_lines
    made_up = {"lines": [
        {"name": "Light fixture type P1: mini pendant", "aiQty": 6},
        {"name": "Light fixture type R1: troffer", "aiQty": 10}, {"name": "Light fixture type R1E: troffer, emergency", "aiQty": 4},
        {"name": "DUPLEX RECEPTACLE @ 18\"", "aiQty": 12},
    ]}
    rows = [
        {"item": "P1", "count": "6", "match": "^Type P1:", "scored": ""},
        {"item": "R1 incl. R1E", "count": "10", "match": "^Type R1E?:", "scored": ""},   # 14 for 10: 60%
        {"item": "Duplex", "count": "20", "match": "^DUPLEX RECEPTACLE", "scored": "no"},  # reported, not scored
    ]
    r = score_lines(made_up, rows)
    assert [x["found"] for x in r["rows"]] == [6, 14, 12]
    assert r["rows"][1]["score"] == 0.6 and r["rows"][2]["scored"] is False
    assert r["score"] == pytest.approx((6 * 1 + 10 * 0.6) / 16, abs=1e-4) and r["keyItems"] == 16
