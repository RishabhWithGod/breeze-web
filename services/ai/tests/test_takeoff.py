from collections import Counter

import pytest

from breeze_ai import pipeline
from breeze_ai.pipeline import JobError, analyze, find_similar
from breeze_ai.schema import AnalyzeResult
from breeze_ai.storage import LocalStorage
from tests import make_fixture as fx


@pytest.fixture
def store(tmp_path):
    return LocalStorage(tmp_path)


def test_counts_from_legend_are_exact(plan_pdf, store):
    r = analyze(plan_pdf, "j1", "t1", store, None)
    qty = {l.kind: l.aiQty for l in r.lines}
    assert qty == {"receptacle": len(fx.RECEPTACLES), "gfci": len(fx.GFCI), "troffer": len(fx.TROFFERS), "junction": len(fx.JBOXES)}
    assert [s.text for s in r.legend][0].startswith("DUPLEX RECEPTACLE")
    assert all(i.page == 1 for i in r.items)  # nothing counted on the schedule sheet
    # nothing found inside the legend box
    assert not [i for i in r.items if i.bboxPt[0] > 1900 and i.bboxPt[1] < 320]
    # every item sits on a symbol we drew
    drawn = [(x, y) for x, y, _ in fx.RECEPTACLES + fx.GFCI + fx.TROFFERS + fx.JBOXES]
    for i in r.items:
        cx, cy = (i.bboxPt[0] + i.bboxPt[2]) / 2, (i.bboxPt[1] + i.bboxPt[3]) / 2
        assert min(abs(cx - x) + abs(cy - y) for x, y in drawn) < 12


def test_result_files_written(plan_pdf, store, tmp_path):
    r = analyze(plan_pdf, "j1", "t1", store, None)
    assert (tmp_path / r.sheets[0].imageKey).exists()
    assert all((tmp_path / s.imageKey).exists() for s in r.legend)
    AnalyzeResult.model_validate_json(r.model_dump_json())


def test_circuit_tag(plan_pdf, store):
    r = analyze(plan_pdf, "j1", "t1", store, None)
    tagged = [i for i in r.items if i.tags.get("circuit") == "LP1-12"]
    assert len(tagged) == 1 and tagged[0].kind == "receptacle"


def test_panel_schedules_need_the_ai(plan_pdf, store):
    r = analyze(plan_pdf, "j1", "t1", store, None)
    assert "PANEL_SCHEDULES_SKIPPED" in {w.code for w in r.warnings}


def test_find_similar(plan_pdf, store):
    x, y, _ = fx.RECEPTACLES[-1]
    r = find_similar(plan_pdf, "j2", "t1", store, page=1, bbox_pt=[x - 14, y - 16, x + 14, y + 16], kind="receptacle")
    kinds = Counter(i.kind for i in r.items)
    # the GFCI symbols are a duplex plus "GFI", so they are found too and marked as GFCI from the tag
    assert kinds == {"receptacle": len(fx.RECEPTACLES), "gfci": len(fx.GFCI)}
    assert all(i.method == "example_match" for i in r.items)


def test_find_similar_blank_box(plan_pdf, store):
    with pytest.raises(JobError) as e:
        find_similar(plan_pdf, "j3", "t1", store, page=1, bbox_pt=[50, 50, 80, 80])
    assert e.value.code == "EMPTY_SELECTION"


def test_bad_pdf(store):
    with pytest.raises(JobError) as e:
        analyze(b"not a pdf", "j4", "t1", store, None)
    assert e.value.code == "PDF_UNREADABLE"


class FakeProvider:
    def __init__(self, reject_kind=None):
        self.calls = 0
        self.reject_kind = reject_kind
        self.verified = 0

    def map_legend(self, descriptions):
        self.calls += 1
        return [{"index": i, "kind": "other", "category": "Other", "commodityHint": f"hint {i}"} for i in range(len(descriptions))]

    def verify_matches(self, legend_img, legend_text, crops):
        self.calls += 1
        self.verified += len(crops)
        return [not (self.reject_kind and self.reject_kind in legend_text) for _ in crops]

    def find_symbols(self, legend, tile):
        self.calls += 1
        self.looked = getattr(self, "looked", 0) + 1
        self.legend_names = [n for n, _ in legend]
        return list(getattr(self, "points", []))

    def find_fixtures(self, types, tile):
        self.calls += 1
        self.fixture_tiles = getattr(self, "fixture_tiles", 0) + 1
        return list(getattr(self, "fixtures", []))

    def read_fixture_types(self, piece):
        self.calls += 1
        return []

    def read_panel_schedules(self, page_text):
        self.calls += 1
        assert "PANEL LP-1 SCHEDULE" in page_text
        return [{"panel": "LP-1", "voltage": None, "circuits": [{"ckt": 1, "desc": "RECEPTACLES CLASSROOM 101", "amps": 20, "poles": 1, "va": None, "phase": None}]}]


def test_with_the_ai(plan_pdf, store, monkeypatch):
    monkeypatch.setattr(pipeline, "SETTLED", 1.01)  # send every match for a second look
    llm = FakeProvider(reject_kind="TROFFER")
    r = analyze(plan_pdf, "j5", "t1", store, llm)
    assert r.legend[0].commodityHint == "hint 0"
    assert r.legend[0].mappedBy == "rules"  # rules win when they match
    assert r.panelSchedules[0].panel == "LP-1" and r.panelSchedules[0].circuits[0].amps == 20
    assert llm.verified == len(r.items)
    qty = {l.kind: l.aiQty for l in r.lines}
    assert qty["troffer"] == 0  # rejected matches drop out of the total but stay in review
    assert sum(1 for i in r.items if i.tags.get("checked") == "ai_rejected") == len(fx.TROFFERS)
    assert r.stats.llmCalls == llm.calls


def test_plan_look_adds_missed_devices(plan_pdf, store):
    base = analyze(plan_pdf, "j6", "t1", store, None)
    llm = FakeProvider()
    llm.points = [{"symbol": 0, "x": 500, "y": 500}]  # one device at the middle of every tile
    r = analyze(plan_pdf, "j6", "t1", store, llm)
    assert llm.looked >= 1
    assert any("RECEPTACLE" in n.upper() for n in llm.legend_names) and any("TROFFER" in n.upper() for n in llm.legend_names)
    added = [i for i in r.items if i.method == "plan_look"]
    assert added and all(i.tags.get("by") == "ai" for i in added)
    # devices only the AI saw get a close-up check: confirmed ones need no review
    assert all(i.confidence >= pipeline.SETTLED if i.tags.get("checked") == "ai" else i.confidence in (0.6, 0.8, 0.15) for i in added)
    assert any(i.tags.get("checked") for i in added)
    # every device on a sheet the AI read carries how many of the three counts agreed
    assert all(i.tags.get("agreement") for i in r.items if i.kind in ("receptacle", "gfci", "junction") and not i.excluded)
    # added devices count in the same line as the matched ones
    sid = added[0].symbolId
    before = next(l.aiQty for l in base.lines if l.symbolId == sid)
    after = next(l.aiQty for l in r.lines if l.symbolId == sid)
    assert after == before + sum(1 for i in added if not i.excluded)
    assert "PLAN_LOOK" in {w.code for w in r.warnings}


def test_plan_look_off(plan_pdf, store):
    llm = FakeProvider()
    analyze(plan_pdf, "j7", "t1", store, llm, look=False)
    assert not getattr(llm, "looked", 0)


def test_the_ai_builds_a_legend_when_the_set_has_none(plan_pdf, store, monkeypatch):
    from breeze_ai import auto_legend
    monkeypatch.setattr(pipeline, "find_legends", lambda page, gray, dpi: [])
    # one tile covering the whole sheet, so the fake can answer in sheet coordinates
    monkeypatch.setattr(auto_legend, "_tiles", lambda sheet, k, shape, shift=0: [(0, 0, shape[1], shape[0])])
    x, y, _ = fx.RECEPTACLES[1]

    class Builder(FakeProvider):
        def build_legend(self, tile):
            self.calls += 1
            to = lambda v, size: int(v / size * 1000)
            return [{"name": "Duplex receptacle", "kind": "receptacle",
                     "x0": to(x - 13, fx.W), "y0": to(y - 14, fx.H), "x1": to(x + 13, fx.W), "y1": to(y + 14, fx.H)}]

    r = analyze(plan_pdf, "j8", "t1", store, Builder())
    assert "AUTO_LEGEND" in {w.code for w in r.warnings} and "NO_LEGEND" not in {w.code for w in r.warnings}
    assert [s.text for s in r.legend] == ["Duplex receptacle"]
    qty = {l.kind: l.aiQty for l in r.lines}
    # the plain duplex is found everywhere; GFCI symbols are a duplex plus "GFI" and come out as GFCI
    assert qty.get("receptacle", 0) + qty.get("gfci", 0) >= len(fx.RECEPTACLES)


def test_no_legend_without_the_ai(plan_pdf, store, monkeypatch):
    monkeypatch.setattr(pipeline, "find_legends", lambda page, gray, dpi: [])
    r = analyze(plan_pdf, "j9", "t1", store, None)
    assert "NO_LEGEND" in {w.code for w in r.warnings}


def test_oversize_sheet_is_refused_before_rendering(store):
    import io

    from reportlab.pdfgen import canvas

    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=(200 * 72, 200 * 72))  # 200 x 200 in would need gigabytes to render
    c.drawString(100, 100, "E-101 POWER PLAN")
    c.save()
    with pytest.raises(JobError) as e:
        analyze(buf.getvalue(), "j5", "t1", store, None)
    assert e.value.code == "PAGE_TOO_LARGE"


def _item(n: int, method: str, conf: float = 0.9) -> "pipeline.Item":
    return pipeline.Item(id=f"i{n}", name="Light fixture type C", kind="troffer", category="Devices", symbolId="fix_C", page=1,
                         sheetType="lighting_plan", bboxPt=[0, 0, 1, 1], confidence=conf, score=0.0, method=method)


def test_a_count_resting_mostly_on_the_ai_alone_is_flagged():
    # 3 tags on the plan, 10 more fixtures only the AI saw: every item looks sure, the total does not
    its = [_item(i, "tag_count") for i in range(3)] + [_item(10 + i, "plan_look") for i in range(10)]
    (line,) = pipeline._lines(its)
    assert line.aiQty == 13 and line.confidence < 0.9
    # a tagged row with a few untagged fixtures added stays settled
    its = [_item(i, "tag_count") for i in range(10)] + [_item(10 + i, "plan_look") for i in range(4)]
    (line,) = pipeline._lines(its)
    assert line.confidence >= 0.9


def test_many_rejected_finds_flag_the_line():
    its = [_item(i, "legend_match") for i in range(3)] + [_item(10 + i, "legend_match", 0.15) for i in range(6)]
    (line,) = pipeline._lines(its)
    assert line.aiQty == 3 and line.confidence < 0.9


def test_data_outlets_are_counted_but_combo_boxes_stay_receptacles():
    from breeze_ai.kinds import kind_for
    assert kind_for("DATA MOUNTING PLATE AND PULL STRING ABOVE ACCESSIBLE CEILING") == ("other", "Devices")
    assert kind_for("TELEPHONE/DATA OUTLET") == ("other", "Devices")
    assert kind_for("COMBINATION POWER/DATA FLOOR BOX")[0] == "receptacle"
    assert kind_for("REQUEST TO EXIT DEVICE") == ("other", "Other")
    assert kind_for("REFER TO CIVIL PLANS FOR TELEPHONE/DATA. COORDINATE WITH UTILITY") is None


def test_a_count_seen_by_only_one_of_three_counts_is_flagged():
    # a legend of near-identical receptacle variants: each "matches" once, the close-up says yes,
    # but neither of the AI's looks saw it
    its = [_item(0, "legend_match")]
    its[0].tags["agreement"] = "1/3"
    (line,) = pipeline._lines(its)
    assert line.confidence < 0.9
    its = [_item(i, "legend_match") for i in range(4)]
    for i, a in zip(its, ("1/3", "3/3", "3/3", "2/3")):
        i.tags["agreement"] = a
    (line,) = pipeline._lines(its)
    assert line.confidence >= 0.9


def test_other_trades_sheets_are_skimmed_not_read(store, monkeypatch):
    """A set with electrical sheets reads only those in full: an architectural sheet is looked over (its
    title block) and never parsed or counted, and the electrical counts are the same as without it."""
    monkeypatch.setattr(pipeline, "SHEET_WORKERS", 1)
    read = []
    real = pipeline.read_sheet
    monkeypatch.setattr(pipeline, "read_sheet", lambda page: read.append(page.number) or real(page))
    r = analyze(fx.build(architectural=True), "j1", "t1", store, None)
    assert read == [2, 3]
    arch = r.sheets[0]
    assert (arch.sheetNumber, arch.discipline, arch.counted, arch.imageKey) == ("A-101", "architectural", False, None)
    qty = {l.kind: l.aiQty for l in r.lines}
    assert qty == {"receptacle": len(fx.RECEPTACLES), "gfci": len(fx.GFCI), "troffer": len(fx.TROFFERS), "junction": len(fx.JBOXES)}
    assert all(i.page == 2 for i in r.items)


def test_a_set_with_no_electrical_sheet_is_read_in_full():
    import io

    from reportlab.pdfgen import canvas
    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=(fx.W, fx.H))
    fx.architectural_page(c)
    c.showPage()
    c.save()
    modes, _ = pipeline._triage(pipeline.open_pdf(buf.getvalue()))
    assert modes == {0: "read"}
    modes, _ = pipeline._triage(pipeline.open_pdf(fx.build(architectural=True)))
    assert modes == {0: "skim", 1: "read", 2: "read"}
