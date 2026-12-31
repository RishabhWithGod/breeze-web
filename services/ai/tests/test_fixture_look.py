"""The AI's fixture look against lights counted by type tag."""
from types import SimpleNamespace

import numpy as np

from breeze_ai import fixture_look as fl
from breeze_ai.count import Found, Symbol
from breeze_ai.fixtures import FixtureType


class Page:
    number = 1

    def render_gray(self, dpi):
        return np.full((1000, 1000), 255, np.uint8)  # 480 x 480 pt at 150 DPI: one tile

    def release(self):
        pass


class Looker:
    """Both looks see three A fixtures in a row (one tag beside the first) and nothing by the second A tag."""

    def __init__(self):
        self.calls = 0

    def find_fixtures(self, types, tile):
        self.calls += 1
        h, w = tile.shape
        k = 150 / 72
        # positions in page points, converted to the tile's 0-1000 scale (tiles start at 0,0 here)
        pts = [(100, 100), (140, 100), (180, 100)]
        return [{"type": "A", "x": int(x * k / w * 1000), "y": int(y * k / h * 1000)} for x, y in pts]

    answer = None  # the close-up check: None means the request failed

    def verify_fixtures(self, tag, description, crops, at_tag):
        self.checked = getattr(self, "checked", 0) + len(crops)
        return [self.answer if at_tag else True for _ in crops]


def _tag(sym, x, y):
    return Found(sym, 1, (x - 3, y - 4, x + 3, y + 4), 0, 0.85, {"type": "A"})


def test_rows_are_counted_and_stray_tags_dropped(monkeypatch):
    monkeypatch.setattr(fl, "_tiles", lambda sheet, k, shape, shift=0: [(0, 0, 1000, 1000)])
    sym = Symbol("fix_A", "Light fixture type A", "troffer", "Devices", np.zeros((1, 1), np.uint8), method="tag_count")
    sheet = SimpleNamespace(viewports=[SimpleNamespace(bboxPt=(0, 0, 480, 480), kind="plan")])
    tags = [_tag(sym, 100, 120), _tag(sym, 400, 400)]  # one tag by the row, one stray letter A
    llm = Looker()
    llm.answer = False  # close up, the stray A labels no fixture
    out, stats = fl.fixture_look(llm, [Page()], {1: sheet}, [FixtureType("A", "2x4 panel", 1)], {"A": sym}, tags)
    kept = [f for f in out if f.tags.get("checked") != "ai_rejected"]
    assert len(kept) == 3  # the tagged fixture plus the two untagged ones in its row
    assert stats == {"pages": 1, "settled": 1, "added": 2, "dropped": 1}
    assert tags[0].tags["votes"] == "3" and tags[0].tags.get("settled")
    assert tags[1].tags["checked"] == "ai_rejected"


def test_looks_that_disagree_settle_nothing(monkeypatch):
    monkeypatch.setattr(fl, "_tiles", lambda sheet, k, shape, shift=0: [(0, 0, 1000, 1000)])

    class Unsure(Looker):
        def find_fixtures(self, types, tile):
            n = 1 + self.calls % 2  # the looks alternate between one and two fixtures
            return super().find_fixtures(types, tile)[:n]

    sym = Symbol("fix_A", "Light fixture type A", "troffer", "Devices", np.zeros((1, 1), np.uint8), method="tag_count")
    sheet = SimpleNamespace(viewports=[SimpleNamespace(bboxPt=(0, 0, 480, 480), kind="plan")])
    tags = [_tag(sym, 100, 120), _tag(sym, 400, 400)]
    out, stats = fl.fixture_look(Unsure(), [Page()], {1: sheet}, [FixtureType("A", "2x4 panel", 1)], {"A": sym}, tags)
    assert stats["settled"] == 0 and stats["dropped"] == 0
    assert not any(f.tags.get("checked") for f in out)  # a failed close-up check drops nothing


def test_close_up_keeps_a_tag_the_looks_missed(monkeypatch):
    monkeypatch.setattr(fl, "_tiles", lambda sheet, k, shape, shift=0: [(0, 0, 1000, 1000)])
    sym = Symbol("fix_A", "Light fixture type A", "troffer", "Devices", np.zeros((1, 1), np.uint8), method="tag_count")
    sheet = SimpleNamespace(viewports=[SimpleNamespace(bboxPt=(0, 0, 480, 480), kind="plan")])
    tags = [_tag(sym, 100, 120), _tag(sym, 400, 400)]
    llm = Looker()
    llm.answer = True  # close up, the second A does label a fixture both looks missed
    out, stats = fl.fixture_look(llm, [Page()], {1: sheet}, [FixtureType("A", "2x4 panel", 1)], {"A": sym}, tags)
    assert stats["dropped"] == 0 and tags[1].tags.get("settled") and tags[1].tags["checked"] == "ai"
    assert len([f for f in out if f.tags.get("checked") != "ai_rejected"]) == 4


def test_a_count_the_looks_do_not_back_is_marked(monkeypatch):
    # both looks see three fixtures; five tags of A are written there (and close up each labels a light):
    # 5 is not what either look counted, so the type goes to review
    monkeypatch.setattr(fl, "_tiles", lambda sheet, k, shape, shift=0: [(0, 0, 1000, 1000)])
    sym = Symbol("fix_A", "Light fixture type A", "troffer", "Devices", np.zeros((1, 1), np.uint8), method="tag_count")
    sheet = SimpleNamespace(viewports=[SimpleNamespace(bboxPt=(0, 0, 480, 480), kind="plan")])
    tags = [_tag(sym, 100, 120)] + [_tag(sym, 300 + 30 * i, 400) for i in range(4)]
    llm = Looker()
    llm.answer = True
    out, stats = fl.fixture_look(llm, [Page()], {1: sheet}, [FixtureType("A", "2x4 panel", 1)], {"A": sym}, tags)
    kept = [f for f in out if f.tags.get("checked") != "ai_rejected"]
    assert len(kept) > 3 and stats["off"] == 1 and all(f.tags.get("off_looks") for f in kept)


def test_a_fixture_only_one_look_saw_is_not_added(monkeypatch):
    monkeypatch.setattr(fl, "_tiles", lambda sheet, k, shape, shift=0: [(0, 0, 1000, 1000)])

    class Half(Looker):
        def find_fixtures(self, types, tile):
            pts = super().find_fixtures(types, tile)
            return pts if self.calls % 2 else pts[:2]  # the second look misses the end of the row

    sym = Symbol("fix_A", "Light fixture type A", "troffer", "Devices", np.zeros((1, 1), np.uint8), method="tag_count")
    sheet = SimpleNamespace(viewports=[SimpleNamespace(bboxPt=(0, 0, 480, 480), kind="plan")])
    tags = [_tag(sym, 100, 120)]
    llm = Half()
    llm.answer = True
    out, stats = fl.fixture_look(llm, [Page()], {1: sheet}, [FixtureType("A", "2x4 panel", 1)], {"A": sym}, tags)
    added = [f for f in out if f.tags.get("by") == "ai"]
    assert len(added) == 1 and added[0].tags["votes"] == "2"
