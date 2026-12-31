import pytest

from breeze_ai.pdfdoc import PdfDoc
from breeze_ai.sheets import parse_scale, read_sheet


@pytest.mark.parametrize("text,ft_per_pt", [
    ('SCALE: 1/8" = 1\'-0"', 8 / 72),
    ("3/16\"=1'-0\"", (16 / 3) / 72),
    ("1 1/2\" = 1'-0\"", (1 / 1.5) / 72),
    ("1/4” = 1’-0”", 4 / 72),
    ("1\" = 20'", 20 / 72),
    ("SCALE 1:100", 100 / 864),
])
def test_parse_scale(text, ft_per_pt):
    _, got, nts = parse_scale(text)
    assert got == pytest.approx(ft_per_pt)
    assert not nts


@pytest.mark.parametrize("text", ["SCALE: NTS", "NOT TO SCALE", "N.T.S."])
def test_parse_nts(text):
    assert parse_scale(text)[2] is True


def test_no_scale():
    assert parse_scale("CLASSROOM 101") is None
    assert parse_scale("PANEL LP-1 20A/1P") is None


def test_read_sheets(plan_pdf):
    with PdfDoc(plan_pdf) as doc:
        plan, sched = (read_sheet(p) for p in doc.pages)
    assert (plan.sheet_number, plan.type, plan.discipline, plan.counted) == ("E-201", "power_plan", "electrical", True)
    assert plan.title == "POWER PLAN - LEVEL 1"
    assert plan.scale.ft_per_pt == pytest.approx(8 / 72)
    assert (sched.sheet_number, sched.type, sched.counted) == ("E-501", "panel_schedule", False)


def test_view_kind_flags_demo_and_enlarged():
    from breeze_ai.sheets import SheetInfo, _view_kind
    info = SheetInfo.__new__(SheetInfo)
    assert _view_kind("ENTRY LEVEL DEMO PLAN", info) == "demo"
    assert _view_kind("ENLARGED ELECTRICAL ROOM PLAN", info) == "enlarged"
    assert _view_kind("ENTRY LEVEL LIGHTING AND POWER PLAN", info) == "plan"


def test_home_run_is_not_a_panel():
    from breeze_ai.kinds import kind_for
    assert kind_for("HOMERUN TO PANEL")[0] == "conduit"
    assert kind_for("PANELBOARD")[0] == "panel"


def test_home_run_rows_are_not_counted():
    from breeze_ai.pipeline import LINEAR_KINDS
    assert "conduit" in LINEAR_KINDS


def test_ocr_phrase_split_and_dedupe():
    from breeze_ai.ocr import _dedupe, _split
    from breeze_ai.pdfdoc import Word
    whole = (100, 100, 400, 120, "FLOOR PLAN", False)
    cut = (300, 100, 400, 120, "PLAN", True)
    kept = _dedupe([cut, whole])
    assert [p[4] for p in kept] == ["FLOOR PLAN"]
    words = _split(kept[0], 150 / 72, Word)
    assert [w.text for w in words] == ["FLOOR", "PLAN"]
    assert words[0].x1 < words[1].x0
