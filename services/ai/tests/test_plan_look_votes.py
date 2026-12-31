import numpy as np

from breeze_ai.count import Found, Symbol
from breeze_ai.plan_look import _one_weak_per_device, _pick

T = np.zeros((20, 20), np.uint8)
DUP = Symbol("dup", "DUPLEX", "receptacle", "Devices", T)
IG = Symbol("ig", "ISOLATED GROUND DUPLEX", "receptacle", "Devices", T)
SW = Symbol("sw", "SWITCH", "switch", "Devices", T)


def f(sym, x, votes="1", weak=True, score=0.7):
    return Found(sym, 1, (x, 100, x + 10, 110), 0, score, {"votes": votes, **({"weak": "1"} if weak else {})})


def test_look_naming_the_look_alike_still_votes_for_the_weak_match():
    w = f(DUP, 100)
    assert _pick(IG, [w]) is w  # same family: the device is still found


def test_other_family_weak_match_gets_no_vote():
    assert _pick(SW, [f(DUP, 100)]) is None


def test_named_symbol_and_backed_match_preferred():
    a, b = f(DUP, 100, score=0.75), f(IG, 100, score=0.7)
    assert _pick(IG, [a, b]) is b
    strong = f(DUP, 100, weak=False)
    assert _pick(IG, [a, strong]) is strong


def test_one_weak_match_per_device():
    a, b, c = f(DUP, 100, votes="3"), f(IG, 101, votes="2"), f(IG, 400, votes="2")
    _one_weak_per_device([a, b, c], 120)
    assert (a.tags["votes"], b.tags["votes"], c.tags["votes"]) == ("3", "1", "2")


def _item(i, page, x, score=0.7, conf=0.25, weak=True, sid="dup"):
    from breeze_ai.schema import Item
    return Item(id=f"i{i}", name="DUPLEX", kind="receptacle", category="Devices", symbolId=sid, page=page,
                sheetType="power_plan", bboxPt=[x, 100, x + 10, 110], tags={"weak": "1"} if weak else {},
                confidence=conf, score=score, method="legend_match")


def test_weak_check_skips_title_block_repeats():
    from breeze_ai import pipeline
    syms = {"dup": DUP}
    repeat = [_item(i, p, 2000) for i, p in enumerate((1, 2, 3))]
    real = _item(9, 1, 500)
    got = pipeline._weak_to_check(repeat + [real], syms)
    assert got == [real]


def test_confirmed_weak_match_does_not_double_count():
    from breeze_ai import pipeline
    strong = _item(1, 1, 500, conf=0.9, weak=False)
    a = _item(2, 1, 501, conf=pipeline.WEAK_CONFIRMED, score=0.7)
    b = _item(3, 1, 800, conf=pipeline.WEAK_CONFIRMED, score=0.7)
    c = _item(4, 1, 801, conf=pipeline.WEAK_CONFIRMED, score=0.68)
    assert pipeline._one_count_per_spot([strong, a, b, c]) == 2
    assert (a.confidence, b.confidence, c.confidence) == (pipeline.WEAK_CONF, pipeline.WEAK_CONFIRMED, pipeline.WEAK_CONF)
