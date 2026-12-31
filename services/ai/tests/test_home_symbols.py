from types import SimpleNamespace

import numpy as np

from breeze_ai.count import Symbol, _names_outlet, count_text
from breeze_ai.kinds import kind_for
from breeze_ai.pdfdoc import Word, group_lines


def _page(words):
    return SimpleNamespace(number=1, words=words, lines=group_lines(words))


def _switches(text_small):
    return Symbol("s", "SWITCH", "switch", "Devices", np.zeros((1, 1), np.uint8),
                  text_main="S", text_small=frozenset(text_small), method="text_match")


def test_a_bank_written_SS_counts_one_switch_per_letter():
    page = _page([Word("SS", 100, 100, 112, 109, 9.0), Word("S", 300, 100, 306, 109, 9.0)])
    assert len(count_text(page, _switches(()))) == 3
    assert count_text(page, _switches({"3"})) == []


def test_a_bank_with_a_three_way_mark_splits_into_one_three_way_and_plain_switches():
    page = _page([Word("SSS", 100, 100, 118, 109, 9.0), Word("3", 119, 105, 122, 110, 5.0)])
    assert len(count_text(page, _switches(()))) == 2
    assert len(count_text(page, _switches({"3"}))) == 1


def test_only_labels_that_name_the_outlet_make_a_variant():
    assert _names_outlet({"GFI"})
    assert _names_outlet({"GFI/", "WP"})
    assert _names_outlet({"220"})
    assert not _names_outlet({"WP"})  # how it is covered, not which outlet
    assert not _names_outlet({"C"})  # a stray letter


def test_hardwired_smoke_and_co_detectors_are_counted():
    assert kind_for("SMOKE DETECTOR") == ("other", "Devices")
    assert kind_for("SMOKE / CARBON MONOXIDE DETECTOR") == ("other", "Devices")
